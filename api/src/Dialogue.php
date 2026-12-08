<?php
declare(strict_types=1);

namespace Cineparse;

/** Read side of src/semantic/dialogue.js */
final class Dialogue
{
    /** @return array<string,mixed> */
    public static function view(Project $p, array $d, bool $withShots): array
    {
        $ch = $d['character_id'] ? Catalog::row($p, Catalog::resolveId($p, $d['character_id'])) : null;
        $out = [
            'id' => $d['id'], 'source_id' => $d['source_id'], 'start' => $d['start'], 'end' => $d['end'], 'text' => $d['text'],
            'speaker_label' => $d['speaker'] ?? 'unknown', 'character_id' => $ch['id'] ?? $d['character_id'] ?? null, 'character_name' => $ch['name'] ?? null,
            'confidence' => $d['confidence'], 'words' => Js::unj($d['words']), 'edited' => (bool) $d['edited'], 'origin' => $d['origin'],
            'kind' => $d['kind'], 'language' => $d['language'], 'machine_text' => $d['machine_text'], 'created_at' => $d['created_at'], 'updated_at' => $d['updated_at'],
        ];
        if ($withShots) {
            $out['shot_ids'] = array_column($p->db->all('SELECT id FROM shots WHERE source_id=? AND end>? AND start<? ORDER BY start', $d['source_id'], $d['start'], $d['end']), 'id');
        }
        return $out;
    }

    /** @return array<string,mixed> */
    public static function list(Project $p, Request $r): array
    {
        $has = static fn (string $k) => array_key_exists($k, $r->query);
        $w = ["kind<>'deleted'"];
        $a = [];
        if ($r->q('source')) { $w[] = 'source_id=?'; $a[] = $r->q('source'); }
        if ($has('from')) { $w[] = 'end>?'; $a[] = $r->num('from'); }
        if ($has('to')) { $w[] = 'start<?'; $a[] = $r->num('to'); }
        if ($r->q('q')) { $w[] = 'text LIKE ?'; $a[] = '%' . $r->q('q') . '%'; }
        if ($r->q('speaker')) { $w[] = 'speaker=?'; $a[] = $r->q('speaker'); }
        if ($r->q('character')) { $w[] = 'character_id=?'; $a[] = $r->q('character'); }
        if ($r->q('kind')) { $w[] = 'kind=?'; $a[] = $r->q('kind'); }
        if ($has('edited')) { $w[] = 'edited=' . (($r->query['edited'] === 'true') ? 1 : 0); }
        if ($r->q('shot')) {
            $s = $p->db->get('SELECT * FROM shots WHERE id=?', $r->q('shot')) ?? throw new Fallback('no shot');
            $w[] = 'source_id=? AND end>? AND start<?';
            array_push($a, $s['source_id'], $s['start'], $s['end']);
        }
        $where = 'WHERE ' . implode(' AND ', $w);
        $total = (int) $p->db->get("SELECT COUNT(*) n FROM dialogue $where", ...$a)['n'];
        $limit = min(Js::numOr($r->query['limit'] ?? null, 1000), 10000);
        $offset = Js::numOr($r->query['offset'] ?? null, 0);
        $rows = $p->db->all("SELECT * FROM dialogue $where ORDER BY source_id, start, id LIMIT ? OFFSET ?", ...[...$a, $limit, $offset]);
        $withShots = ($r->query['with_shots'] ?? '') === '1';
        return ['total' => $total, 'limit' => $limit, 'offset' => $offset, 'lines' => array_map(static fn ($d) => self::view($p, $d, $withShots), $rows)];
    }

    /** @return list<array<string,mixed>> */
    public static function speakers(Project $p, ?string $source): array
    {
        $w = ["kind<>'deleted'"];
        $a = [];
        if ($source) { $w[] = 'source_id=?'; $a[] = $source; }
        $rows = $p->db->all("SELECT source_id, COALESCE(speaker,'unknown') AS label, COUNT(*) lines, SUM(end-start) seconds FROM dialogue WHERE " . implode(' AND ', $w) . ' GROUP BY source_id, label ORDER BY source_id, lines DESC', ...$a);
        return array_map(static function ($r) use ($p) {
            $m = $p->db->get('SELECT character_id FROM speakers WHERE source_id=? AND label=?', $r['source_id'], $r['label']);
            $a = ($m && $m['character_id']) ? Catalog::row($p, Catalog::resolveId($p, $m['character_id'])) : null;
            return [
                'source_id' => $r['source_id'], 'label' => $r['label'], 'lines' => $r['lines'],
                'seconds' => floor((float) $r['seconds'] * 1e3 + 0.5) / 1e3, 'character_id' => $a['id'] ?? null, 'character_name' => $a['name'] ?? null,
            ];
        }, $rows);
    }
}
