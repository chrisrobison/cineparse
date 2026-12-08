<?php
declare(strict_types=1);

namespace Cineparse;

/** Read side of src/production/media.js (takes and media) */
final class Media
{
    private static function url(Project $p, ?string $rel): ?string
    {
        return $rel ? "/media/{$p->slug}/$rel" : null;
    }

    /** @return array<string,mixed>|null */
    public static function mediaView(Project $p, ?array $m): ?array
    {
        if (!$m) {
            return null;
        }
        return [
            'id' => $m['id'], 'kind' => $m['kind'], 'media_type' => $m['media_type'], 'path' => $m['path'], 'url' => self::url($p, $m['path']),
            'original_name' => $m['original_name'], 'size_bytes' => $m['size_bytes'], 'hash' => $m['hash'], 'mime' => $m['mime'],
            'width' => $m['width'], 'height' => $m['height'], 'duration' => $m['duration'], 'fps' => $m['fps'], 'vcodec' => $m['vcodec'], 'acodec' => $m['acodec'],
            'has_audio' => (bool) $m['has_audio'], 'thumb_url' => self::url($p, $m['thumb_path']), 'poster_url' => self::url($p, $m['poster_path']),
            'proxy_url' => self::url($p, $m['proxy_path']), 'asset_id' => $m['asset_id'], 'prompt_id' => $m['prompt_id'] ?? null,
            'prompt_version' => $m['prompt_version'] ?? null, 'sidecar' => Js::unj($m['sidecar']), 'created_at' => $m['created_at'],
        ];
    }

    /** @return array<string,mixed> */
    public static function takeView(Project $p, array $t): array
    {
        $m = $t['media_id'] ? $p->db->get('SELECT * FROM media WHERE id=?', $t['media_id']) : null;
        return [
            'id' => $t['id'], 'shot_id' => $t['shot_id'], 'take_no' => $t['take_no'], 'kind' => $t['kind'], 'status' => $t['status'], 'chosen' => (bool) $t['chosen'],
            'rating' => $t['rating'], 'notes' => $t['notes'], 'continuity_notes' => $t['continuity_notes'], 'prompt_id' => $t['prompt_id'],
            'prompt_version' => $t['prompt_version'], 'prompt_text' => $t['prompt_text'], 'generator' => $t['generator'], 'model' => $t['model'], 'seed' => $t['seed'],
            'settings' => Js::unj($t['settings']), 'media' => self::mediaView($p, $m), 'created_at' => $t['created_at'], 'updated_at' => $t['updated_at'],
        ];
    }

    /** @return list<array<string,mixed>> */
    public static function listTakes(Project $p, ?string $shot, ?string $kind, ?string $status, ?string $chosen): array
    {
        $w = [];
        $a = [];
        if ($shot) { $w[] = 'shot_id=?'; $a[] = $shot; }
        if ($kind) { $w[] = 'kind=?'; $a[] = $kind; }
        if ($status) { $w[] = 'status=?'; $a[] = $status; }
        if ($chosen !== null) { $w[] = 'chosen=?'; $a[] = $chosen === 'true' ? 1 : 0; }
        $rows = $p->db->all('SELECT * FROM takes ' . ($w ? 'WHERE ' . implode(' AND ', $w) : '') . ' ORDER BY shot_id, kind, take_no', ...$a);
        return array_map(static fn ($t) => self::takeView($p, $t), $rows);
    }

    /** @return array<string,mixed> */
    public static function listMedia(Project $p, Request $r): array
    {
        $limit = Js::numOr($r->query['limit'] ?? null, 500);
        $offset = Js::numOr($r->query['offset'] ?? null, 0);
        if ($offset < 0 || $limit < 0) {
            throw new Fallback('negative paging');
        }
        $asset = $r->q('asset_id') ?? $r->q('asset');
        $shot = $r->q('shot_id') ?? $r->q('shot');
        $w = [];
        $a = [];
        if ($r->q('kind')) { $w[] = 'm.kind=?'; $a[] = $r->q('kind'); }
        if ($r->q('media_type')) { $w[] = 'm.media_type=?'; $a[] = $r->q('media_type'); }
        if ($asset) { $w[] = 'm.asset_id=?'; $a[] = $asset; }
        if ($shot) { $w[] = 'm.id IN (SELECT media_id FROM takes WHERE shot_id=?)'; $a[] = $shot; }
        $rows = $p->db->all('SELECT m.* FROM media m ' . ($w ? 'WHERE ' . implode(' AND ', $w) : '') . ' ORDER BY m.created_at, m.id', ...$a);
        $slice = array_slice($rows, (int) $offset, (int) min($limit, 2000));
        return ['total' => count($rows), 'media' => array_map(static fn ($m) => self::mediaView($p, $m), $slice)];
    }
}
