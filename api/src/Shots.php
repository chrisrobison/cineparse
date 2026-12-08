<?php
declare(strict_types=1);

namespace Cineparse;

/** Read side of src/shots.js + src/shotjson.js */
final class Shots
{
    /** @return array{total:int,limit:int|float,offset:int|float,rows:list<array<string,mixed>>} */
    public static function list(Project $p, Request $r): array
    {
        $w = [];
        $a = [];
        $has = static fn (string $k) => array_key_exists($k, $r->query);
        if ($r->q('source')) { $w[] = 'source_id=?'; $a[] = $r->q('source'); }
        if ($has('from')) { $w[] = 'end>?'; $a[] = $r->num('from'); }
        if ($has('to')) { $w[] = 'start<?'; $a[] = $r->num('to'); }
        if ($r->q('review_status')) { $w[] = 'review_status=?'; $a[] = $r->q('review_status'); }
        if ($r->q('transition')) { $w[] = '(transition_in=? OR transition_out=?)'; $a[] = $r->q('transition'); $a[] = $r->q('transition'); }
        if ($has('min_duration')) { $w[] = 'duration>=?'; $a[] = $r->num('min_duration'); }
        if ($has('max_duration')) { $w[] = 'duration<=?'; $a[] = $r->num('max_duration'); }
        if ($r->q('q')) { $w[] = '(id LIKE ? OR notes LIKE ? OR tags LIKE ?)'; $like = '%' . $r->q('q') . '%'; array_push($a, $like, $like, $like); }

        $A = static fn (string $col) => "EXISTS (SELECT 1 FROM shot_analysis a WHERE a.shot_id=shots.id AND $col)";
        $lower = static fn (string $s) => mb_strtolower($s, 'UTF-8');
        foreach ([['location', 'f_location'], ['character', 'f_characters'], ['prop', 'f_props']] as [$name, $col]) {
            if ($r->q($name)) { $w[] = $A("LOWER(a.$col) LIKE ?"); $a[] = '%' . $lower($r->q($name)) . '%'; }
        }
        foreach ([['time_of_day', 'f_time_of_day'], ['framing', 'f_framing'], ['angle', 'f_angle'], ['movement', 'f_movement'], ['lighting', 'f_lighting'], ['interior_exterior', 'f_interior_exterior']] as [$name, $col]) {
            if ($r->q($name)) { $w[] = $A("a.$col=?"); $a[] = $lower($r->q($name)); }
        }
        $isTrue = static fn (string $k) => ($r->query[$k] ?? '') === 'true';
        if ($has('has_analysis')) { $w[] = ($isTrue('has_analysis') ? '' : 'NOT ') . 'EXISTS (SELECT 1 FROM shot_analysis a WHERE a.shot_id=shots.id)'; }
        if ($r->q('analysis_status')) { $w[] = $A('a.status=?'); $a[] = $r->q('analysis_status'); }
        if ($has('needs_review')) { $w[] = $A('a.needs_review=' . ($isTrue('needs_review') ? 1 : 0)); }
        if ($r->q('asset')) { $w[] = "EXISTS (SELECT 1 FROM catalog_asset_links l WHERE l.shot_id=shots.id AND l.state='active' AND l.asset_id=?)"; $a[] = $r->q('asset'); }
        if ($r->q('scene')) { $w[] = 'EXISTS (SELECT 1 FROM scene_shots ss WHERE ss.shot_id=shots.id AND ss.scene_id=?)'; $a[] = $r->q('scene'); }
        if ($has('unassigned')) { $w[] = ($isTrue('unassigned') ? 'NOT ' : '') . 'EXISTS (SELECT 1 FROM scene_shots ss WHERE ss.shot_id=shots.id)'; }
        if ($has('has_frames')) { $w[] = ($isTrue('has_frames') ? '' : 'NOT ') . 'EXISTS (SELECT 1 FROM shot_frames f WHERE f.shot_id=shots.id)'; }

        $where = $w ? 'WHERE ' . implode(' AND ', $w) : '';
        $total = (int) $p->db->get("SELECT COUNT(*) n FROM shots $where", ...$a)['n'];
        $limit = min(Js::numOr($r->query['limit'] ?? null, 500), 5000);
        $offset = Js::numOr($r->query['offset'] ?? null, 0);
        $rows = $p->db->all("SELECT * FROM shots $where ORDER BY source_id, start LIMIT ? OFFSET ?", ...[...$a, $limit, $offset]);
        return ['total' => $total, 'limit' => $limit, 'offset' => $offset, 'rows' => $rows];
    }

    /** @return array<string,mixed> */
    public static function frameJson(Project $p, array $f): array
    {
        return [
            'id' => $f['id'], 'idx' => $f['idx'], 'role' => $f['role'], 'time' => $f['time'], 'target_time' => $f['target_time'],
            'path' => $f['path'], 'url' => "/media/{$p->slug}/{$f['path']}", 'thumb_path' => $f['thumb_path'], 'thumb_url' => "/media/{$p->slug}/{$f['thumb_path']}",
            'width' => $f['width'], 'height' => $f['height'], 'thumb_width' => $f['thumb_width'], 'thumb_height' => $f['thumb_height'],
            'luma' => $f['luma'], 'dhash' => $f['dhash'], 'ahash' => $f['ahash'], 'redundant' => (bool) $f['redundant'],
            'duplicate_of' => $f['duplicate_of'], 'flags' => Js::unj($f['flags'] ?? null, []),
        ];
    }

    /**
     * Canonical shot representation.
     * @param array<string,array<string,mixed>>|null $sources id => source row
     * @return array<string,mixed>
     */
    public static function json(Project $p, array $s, bool $frames = true, ?array $sources = null): array
    {
        $src = $sources[$s['source_id']] ?? $p->sourceRow($s['source_id']);
        $fps = $src['fps_avg'] ?: null;
        $fr = $frames ? $p->db->all('SELECT * FROM shot_frames WHERE shot_id=? ORDER BY idx', $s['id']) : null;
        $mid = null;
        if ($fr) {
            foreach ($fr as $f) {
                if ($f['role'] === 'middle') { $mid = $f; break; }
            }
            $mid ??= $fr[intdiv(count($fr), 2)] ?? null;
        }
        $out = [
            'id' => $s['id'], 'source_id' => $s['source_id'], 'index' => $s['idx'],
            'start' => Js::round6($s['start']), 'end' => Js::round6($s['end']), 'duration' => Js::round6($s['duration']),
            'start_timecode' => Js::timecode($s['start']), 'end_timecode' => Js::timecode($s['end']),
            'start_frame' => $fps ? (int) Js::round($s['start'] * $fps) : null, 'end_frame' => $fps ? (int) Js::round($s['end'] * $fps) : null,
            'detection_score' => $s['detection_score'], 'transition_in' => $s['transition_in'], 'transition_out' => $s['transition_out'],
            'review_status' => $s['review_status'], 'detector' => $s['detector'], 'raw_scores' => Js::unj($s['raw_scores']), 'params' => Js::unj($s['params']),
            'notes' => $s['notes'] ?? '', 'tags' => Js::unj($s['tags'], []), 'revision' => $s['revision'],
            'thumbnail_url' => $mid ? "/media/{$p->slug}/{$mid['thumb_path']}" : null,
        ];
        if ($fr !== null) {
            $out['frames'] = array_map(static fn ($f) => self::frameJson($p, $f), $fr);
        }
        $out['created_at'] = $s['created_at'];
        $out['updated_at'] = $s['updated_at'];
        return $out;
    }
}
