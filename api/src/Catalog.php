<?php
declare(strict_types=1);

namespace Cineparse;

/** Read side of src/semantic/catalog.js (+ audit.js). */
final class Catalog
{
    public const TYPES = ['character', 'wardrobe_variant', 'location', 'location_variant', 'interior_set', 'exterior_set', 'prop', 'vehicle', 'creature', 'background_element'];
    public const STATUSES = ['proposed', 'confirmed', 'rejected'];

    public static function resolveId(Project $p, string $id): string
    {
        $cur = $id;
        for ($i = 0; $i < 25; $i++) {
            $r = $p->db->get('SELECT merged_into FROM catalog_assets WHERE id=?', $cur);
            if (!$r || !$r['merged_into']) {
                return $cur;
            }
            $cur = $r['merged_into'];
        }
        return $cur;
    }

    public static function row(Project $p, string $id): ?array
    {
        return $p->db->get('SELECT * FROM catalog_assets WHERE id=?', $id);
    }

    /** @return array<string,mixed> */
    public static function require(Project $p, string $id): array
    {
        return self::row($p, self::resolveId($p, $id)) ?? throw new Fallback("no asset $id");
    }

    /** @return list<array<string,mixed>> */
    public static function linkedShots(Project $p, string $assetId): array
    {
        return $p->db->all("SELECT DISTINCT s.id, s.source_id, s.idx, s.start, s.end, s.duration FROM catalog_asset_links l JOIN shots s ON s.id=l.shot_id
            WHERE l.asset_id=? AND l.state='active' ORDER BY s.source_id, s.start", $assetId);
    }

    public static function midThumb(Project $p, string $shotId): ?string
    {
        $fr = $p->db->all('SELECT role,thumb_path FROM shot_frames WHERE shot_id=? ORDER BY idx', $shotId);
        $m = null;
        foreach ($fr as $f) {
            if ($f['role'] === 'middle') { $m = $f; break; }
        }
        $m ??= $fr[intdiv(count($fr), 2)] ?? null;
        return $m ? "/media/{$p->slug}/{$m['thumb_path']}" : null;
    }

    /** @return array<string,mixed> */
    public static function view(Project $p, array $a, bool $detail = false): array
    {
        $shots = self::linkedShots($p, $a['id']);
        $imgs = $p->db->all('SELECT * FROM catalog_asset_images WHERE asset_id=? ORDER BY id', $a['id']);
        $first = $shots[0] ?? null;
        $last = $shots ? $shots[count($shots) - 1] : null;
        $sum = 0.0;
        foreach ($shots as $s) {
            $sum += $s['duration'];
        }
        $out = [
            'id' => $a['id'], 'type' => $a['type'], 'name' => $a['name'], 'description' => $a['description'], 'status' => $a['status'],
            'name_edited' => (bool) $a['name_edited'], 'description_edited' => (bool) $a['description_edited'],
            'origin' => $a['origin'], 'parent_id' => $a['parent_id'], 'merged_into' => $a['merged_into'],
            'meta' => Js::unj($a['meta'], new \stdClass()), 'created_at' => $a['created_at'], 'updated_at' => $a['updated_at'],
            'images' => array_map(static fn ($i) => [
                'id' => $i['id'], 'kind' => $i['kind'], 'path' => $i['path'], 'url' => "/media/{$p->slug}/{$i['path']}",
                'shot_id' => $i['shot_id'], 'frame_id' => $i['frame_id'], 'note' => $i['note'], 'created_at' => $i['created_at'],
            ], $imgs),
            'thumbnail_url' => isset($imgs[0]) ? "/media/{$p->slug}/{$imgs[0]['path']}" : ($first ? self::midThumb($p, $first['id']) : null),
            'stats' => [
                'shots' => count($shots), 'screen_time_seconds' => Js::round6($sum),
                'first_appearance' => $first ? ['shot_id' => $first['id'], 'source_id' => $first['source_id'], 'start' => $first['start']] : null,
                'last_appearance' => $last ? ['shot_id' => $last['id'], 'source_id' => $last['source_id'], 'start' => $last['start'], 'end' => $last['end']] : null,
            ],
            'children' => array_column($p->db->all('SELECT id FROM catalog_assets WHERE parent_id=? AND merged_into IS NULL ORDER BY id', $a['id']), 'id'),
        ];
        if ($detail) {
            $out['links'] = array_map(static function ($l) use ($p) {
                $l['bbox'] = Js::unj($l['bbox']);
                $l['thumbnail_url'] = self::midThumb($p, $l['shot_id']);
                return $l;
            }, $p->db->all('SELECT l.shot_id, l.role, l.confidence, l.basis, l.bbox, l.origin, l.state, s.start, s.end, s.duration, s.source_id FROM catalog_asset_links l JOIN shots s ON s.id=l.shot_id
                WHERE l.asset_id=? ORDER BY s.source_id, s.start', $a['id']));
            $out['aliases'] = array_column($p->db->all('SELECT id FROM catalog_assets WHERE merged_into=?', $a['id']), 'id');
            $out['proposals'] = self::proposals($p, null, null, $a['id'], 'open');
            $out['labels'] = array_column($p->db->all('SELECT label_norm FROM catalog_labels WHERE asset_id=? ORDER BY label_norm', $a['id']), 'label_norm');
        }
        return $out;
    }

    /** @return list<array<string,mixed>> */
    public static function list(Project $p, Request $r): array
    {
        $w = [];
        $a = [];
        if ($t = $r->q('type')) {
            in_array($t, self::TYPES, true) || throw new Fallback('bad type');
            $w[] = 'type=?'; $a[] = $t;
        }
        if ($s = $r->q('status')) {
            in_array($s, self::STATUSES, true) || throw new Fallback('bad status');
            $w[] = 'status=?'; $a[] = $s;
        }
        // JS quirk kept on purpose: the raw query string is passed through, so any non-empty include_merged (even "false") is truthy
        if (!$r->q('include_merged')) { $w[] = 'merged_into IS NULL'; }
        if ($r->q('parent_id')) { $w[] = 'parent_id=?'; $a[] = $r->q('parent_id'); }
        if ($q = $r->q('q')) { $w[] = '(name LIKE ? OR description LIKE ? OR id LIKE ?)'; array_push($a, "%$q%", "%$q%", "%$q%"); }
        $rows = $p->db->all('SELECT * FROM catalog_assets ' . ($w ? 'WHERE ' . implode(' AND ', $w) : '') . ' ORDER BY type, id', ...$a);
        return array_map(static fn ($row) => self::view($p, $row), $rows);
    }

    /** @return array<string,string> */
    public static function aliasMap(Project $p): array|\stdClass
    {
        $out = [];
        foreach ($p->db->all('SELECT id FROM catalog_assets WHERE merged_into IS NOT NULL') as $r) {
            $out[$r['id']] = self::resolveId($p, $r['id']);
        }
        return $out ?: new \stdClass();
    }

    /** @return list<array<string,mixed>> */
    public static function proposals(Project $p, ?string $status, ?string $type, ?string $asset, ?string $statusOverride = null): array
    {
        $status = $statusOverride ?? $status;
        $w = ['1=1'];
        $a = [];
        if ($status) { $w[] = 'status=?'; $a[] = $status; }
        if ($type) { $w[] = 'type=?'; $a[] = $type; }
        if ($asset) { $w[] = '(a_id=? OR b_id=?)'; array_push($a, $asset, $asset); }
        $rows = $p->db->all('SELECT * FROM catalog_merge_proposals WHERE ' . implode(' AND ', $w) . ' ORDER BY score DESC, id', ...$a);
        $side = static function (string $id) use ($p): ?array {
            $r = self::row($p, $id);
            return $r ? [
                'id' => $r['id'], 'name' => $r['name'], 'type' => $r['type'], 'status' => $r['status'],
                'thumbnail_url' => self::view($p, $r)['thumbnail_url'], 'shots' => count(self::linkedShots($p, $id)),
            ] : null;
        };
        return array_map(static fn ($x) => [
            'id' => $x['id'], 'type' => $x['type'], 'a' => $side($x['a_id']), 'b' => $side($x['b_id']), 'score' => $x['score'],
            'rationale' => Js::unj($x['rationale'], new \stdClass()), 'method' => $x['method'], 'llm_verdict' => Js::unj($x['llm_verdict']),
            'status' => $x['status'], 'dismissed_by' => $x['dismissed_by'], 'created_at' => $x['created_at'], 'updated_at' => $x['updated_at'],
        ], $rows);
    }

    /** @return list<array<string,mixed>> */
    public static function merges(Project $p, Request $r): array
    {
        $status = array_key_exists('status', $r->query) ? $r->query['status'] : 'auto_merged';
        $w = [];
        $a = [];
        if ($status && $status !== 'all') { $w[] = 'status=?'; $a[] = $status; }
        if ($r->q('kind')) { $w[] = 'kind=?'; $a[] = $r->q('kind'); }
        $limit = min(Js::numOr($r->query['limit'] ?? null, 200), 1000);
        $rows = $p->db->all('SELECT * FROM catalog_merges ' . ($w ? 'WHERE ' . implode(' AND ', $w) : '') . ' ORDER BY id DESC LIMIT ?', ...[...$a, $limit]);
        $side = static function (string $id) use ($p): array {
            $x = self::row($p, $id);
            return $x ? ['id' => $x['id'], 'name' => $x['name'], 'type' => $x['type'], 'status' => $x['status'], 'merged_into' => $x['merged_into']] : ['id' => $id, 'name' => null];
        };
        return array_map(static fn ($m) => [
            'id' => $m['id'], 'kind' => $m['kind'], 'status' => $m['status'], 'type' => $m['type'],
            'target' => $side($m['target_id']), 'from' => $side($m['from_id']),
            'evidence' => Js::unj($m['evidence'], new \stdClass()), 'created_at' => $m['created_at'], 'updated_at' => $m['updated_at'],
        ], $rows);
    }

    /** @return list<array<string,mixed>> */
    public static function audit(Project $p, ?string $type, ?string $id, int|float $limit): array
    {
        $w = [];
        $a = [];
        if ($type) { $w[] = 'entity_type=?'; $a[] = $type; }
        if ($id) { $w[] = 'entity_id=?'; $a[] = $id; }
        $rows = $p->db->all('SELECT * FROM audit_log ' . ($w ? 'WHERE ' . implode(' AND ', $w) : '') . ' ORDER BY id DESC LIMIT ?', ...[...$a, min($limit, 1000)]);
        foreach ($rows as &$row) {
            $row['data'] = Js::unj($row['data']);
        }
        return $rows;
    }
}
