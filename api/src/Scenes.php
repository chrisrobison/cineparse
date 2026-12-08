<?php
declare(strict_types=1);

namespace Cineparse;

/** Read side of src/semantic/scenes.js */
final class Scenes
{
    public static function resolve(Project $p, string $id): string
    {
        $cur = $id;
        for ($i = 0; $i < 25; $i++) {
            $r = $p->db->get('SELECT merged_into FROM scenes WHERE id=?', $cur);
            if (!$r || !$r['merged_into']) {
                return $cur;
            }
            $cur = $r['merged_into'];
        }
        return $cur;
    }

    /** @return array<string,mixed> */
    public static function require(Project $p, string $id): array
    {
        return $p->db->get('SELECT * FROM scenes WHERE id=?', self::resolve($p, $id)) ?? throw new Fallback("no scene $id");
    }

    /** @return list<array<string,mixed>> */
    private static function shotsOf(Project $p, string $sceneId): array
    {
        return $p->db->all('SELECT s.*, ss.origin AS membership FROM scene_shots ss JOIN shots s ON s.id=ss.shot_id WHERE ss.scene_id=? ORDER BY s.source_id, s.start', $sceneId);
    }

    /** @return array<string,mixed> */
    public static function view(Project $p, array $sc, bool $detail = false): array
    {
        $sh = self::shotsOf($p, $sc['id']);
        $ids = array_column($sh, 'id');
        $links = [];
        if ($ids) {
            $ph = implode(',', array_fill(0, count($ids), '?'));
            $links = $p->db->all("SELECT l.shot_id, l.asset_id, l.role, a.type, a.name, a.status FROM catalog_asset_links l JOIN catalog_assets a ON a.id=l.asset_id WHERE l.state='active' AND a.status<>'rejected' AND l.shot_id IN ($ph)", ...$ids);
        }
        $tally = static function (callable $pred) use ($p, $links): array {
            $m = [];   // insertion-ordered like a JS Map
            foreach ($links as $l) {
                if (!$pred($l)) {
                    continue;
                }
                $id = Catalog::resolveId($p, $l['asset_id']);
                if (!isset($m[$id])) {
                    $row = $p->db->get('SELECT name FROM catalog_assets WHERE id=?', $id);
                    $m[$id] = ['asset_id' => $id, 'name' => $row['name'] ?? $l['name'], 'shots' => 0];
                }
                $m[$id]['shots']++;
            }
            $v = array_values($m);
            usort($v, static fn ($a, $b) => ($b['shots'] <=> $a['shots']) ?: strcmp($a['asset_id'], $b['asset_id']));
            return $v;
        };
        $locations = $tally(static fn ($l) => $l['role'] === 'setting');
        $characters = $tally(static fn ($l) => $l['type'] === 'character');
        $first = $sh[0] ?? null;
        $last = $sh ? $sh[count($sh) - 1] : null;
        $thumb = null;
        if ($first) {
            $thumb = Catalog::midThumb($p, $first['id']);
        }
        $sheet = $p->db->get('SELECT path FROM assets WHERE id=?', 'scenesheet:' . $sc['id']);
        $dlg = $first ? (int) $p->db->get('SELECT COUNT(*) n FROM dialogue WHERE source_id=? AND end>? AND start<?', $first['source_id'], $first['start'], $last['end'])['n'] : 0;
        $bnd = $first ? $p->db->get('SELECT * FROM scene_boundaries WHERE shot_id=?', $first['id']) : null;
        $out = [
            'id' => $sc['id'], 'name' => $sc['name'], 'summary' => $sc['summary'], 'source_id' => $first['source_id'] ?? $sc['source_id'],
            'sequence_id' => $sc['sequence_id'], 'origin' => $sc['origin'], 'merged_into' => $sc['merged_into'],
            'name_edited' => (bool) $sc['name_edited'], 'summary_edited' => (bool) $sc['summary_edited'],
            'shot_ids' => $ids, 'shot_count' => count($ids), 'start_shot_id' => $first['id'] ?? null, 'end_shot_id' => $last['id'] ?? null,
            'start' => $first['start'] ?? null, 'end' => $last['end'] ?? null,
            'duration' => $first ? Js::round6($last['end'] - $first['start']) : 0,
            'start_timecode' => $first ? Js::timecode($first['start']) : null, 'end_timecode' => $last ? Js::timecode($last['end']) : null,
            'location' => $locations[0] ?? null, 'locations' => $locations, 'characters' => $characters, 'dialogue_lines' => $dlg,
            'pinned_shots' => array_values(array_map(static fn ($s) => $s['id'], array_filter($sh, static fn ($s) => $s['membership'] === 'manual'))),
            'boundary_before' => $bnd ? ['score' => $bnd['score'], 'threshold' => $bnd['threshold'], 'decision' => $bnd['decision'], 'reasons' => Js::unj($bnd['reasons'], [])] : null,
            'thumbnail_url' => $thumb, 'contact_sheet_url' => $sheet ? "/media/{$p->slug}/{$sheet['path']}" : null,
            'created_at' => $sc['created_at'], 'updated_at' => $sc['updated_at'],
        ];
        if ($detail) {
            $out['shots'] = array_map(static function ($s) use ($p) {
                $b = $p->db->get('SELECT score,decision,reasons FROM scene_boundaries WHERE shot_id=?', $s['id']);
                return [
                    'id' => $s['id'], 'start' => $s['start'], 'end' => $s['end'], 'duration' => $s['duration'], 'membership' => $s['membership'],
                    'boundary_before' => $b ? ['score' => $b['score'], 'decision' => $b['decision'], 'reasons' => Js::unj($b['reasons'], [])] : null,
                ];
            }, $sh);
        }
        return $out;
    }

    private static function sortScenes(array $a, array $b): int
    {
        return strcmp((string) ($a['source_id'] ?? ''), (string) ($b['source_id'] ?? '')) ?: (($a['start'] ?? 0) <=> ($b['start'] ?? 0));
    }

    /** @return list<array<string,mixed>> */
    public static function list(Project $p, ?string $source, ?string $sequence, bool $includeMerged, bool $detail): array
    {
        $w = [];
        $a = [];
        if (!$includeMerged) { $w[] = 'merged_into IS NULL'; }
        if ($source) { $w[] = 'source_id=?'; $a[] = $source; }
        if ($sequence) { $w[] = 'sequence_id=?'; $a[] = $sequence; }
        $rows = $p->db->all('SELECT * FROM scenes ' . ($w ? 'WHERE ' . implode(' AND ', $w) : ''), ...$a);
        $views = array_map(static fn ($r) => self::view($p, $r, $detail), $rows);
        usort($views, [self::class, 'sortScenes']);
        return $views;
    }

    /** @return list<array<string,mixed>> */
    public static function unassigned(Project $p): array
    {
        return $p->db->all('SELECT s.id, s.source_id, s.start, s.end FROM shots s WHERE NOT EXISTS (SELECT 1 FROM scene_shots ss WHERE ss.shot_id=s.id) ORDER BY s.source_id, s.start');
    }

    /** @return list<array<string,mixed>> */
    public static function sequences(Project $p): array
    {
        $out = [];
        foreach ($p->db->all('SELECT * FROM sequences ORDER BY id') as $s) {
            $scenes = array_map(static fn ($r) => self::view($p, $r), $p->db->all('SELECT * FROM scenes WHERE sequence_id=? AND merged_into IS NULL', $s['id']));
            usort($scenes, [self::class, 'sortScenes']);
            $out[] = [
                'id' => $s['id'], 'name' => $s['name'], 'summary' => $s['summary'], 'scene_ids' => array_column($scenes, 'id'),
                'start' => $scenes[0]['start'] ?? null, 'end' => $scenes ? $scenes[count($scenes) - 1]['end'] : null,
                'created_at' => $s['created_at'], 'updated_at' => $s['updated_at'],
            ];
        }
        return $out;
    }
}
