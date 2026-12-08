<?php
declare(strict_types=1);

namespace Cineparse;

/** Read-only view of one project directory + project.sqlite (mirrors the read paths of src/project.js). */
final class Project
{
    public readonly string $dir;
    public readonly string $slug;
    public readonly Db $db;
    /** @var array<string,mixed> */
    private array $row;

    public function __construct(string $dir)
    {
        $this->dir = $dir;
        $this->db = new Db($dir . '/project.sqlite');
        $v = $this->db->get('SELECT MAX(version) v FROM schema_migrations');
        if ((int) ($v['v'] ?? 0) !== Workspace::SCHEMA_VERSION) {
            throw new Fallback('schema version ' . ($v['v'] ?? '?') . ' is not supported by the PHP routes');
        }
        $row = $this->db->get('SELECT * FROM project');
        if (!$row) {
            throw new Fallback('not a project');
        }
        $this->row = $row;
        $this->slug = (string) $row['slug'];
    }

    public function path(string ...$p): string
    {
        return $this->dir . '/' . implode('/', $p);
    }

    /** @return array<string,mixed> */
    public function info(): array
    {
        $r = $this->row;
        return [
            'name' => $r['name'], 'slug' => $r['slug'], 'created_at' => $r['created_at'], 'updated_at' => $r['updated_at'],
            'schema_version' => Workspace::SCHEMA_VERSION,
            'sources' => (int) $this->db->get('SELECT COUNT(*) n FROM sources')['n'],
            'shots' => (int) $this->db->get('SELECT COUNT(*) n FROM shots')['n'],
            'duration' => $this->db->get('SELECT COALESCE(SUM(COALESCE(end_time,duration)),0) d FROM sources')['d'],
        ];
    }

    /** @return list<array<string,mixed>> */
    public function sources(): array
    {
        return $this->db->all('SELECT * FROM sources ORDER BY id');
    }

    /** @return array<string,mixed> */
    public function sourceRow(string $id): array
    {
        return $this->db->get('SELECT * FROM sources WHERE id=?', $id) ?? throw new Fallback("no source $id");
    }

    /** sourceJson + the browser-facing fields added by server.js decorateSource() */
    public function decoratedSource(array $s): array
    {
        $probe = Js::unj($s['probe'] ?? null);
        $hasProxy = is_file($this->path('proxies', $s['id'] . '.mp4'));
        $container = is_object($probe) && isset($probe->container) ? (string) $probe->container : '';
        $v = ['h264', 'vp8', 'vp9', 'av1'];
        $a = ['aac', 'mp3', 'opus', 'vorbis'];
        $playable = in_array($s['vcodec'], $v, true) && (!$s['acodec'] || in_array($s['acodec'], $a, true))
            && (bool) preg_match('/mp4|mov|webm|matroska/', $container);
        $bool = static fn ($x) => $x === null ? null : (bool) $x;
        return [
            'id' => $s['id'], 'filename' => $s['filename'], 'path_kind' => $s['path_kind'],
            'path' => $s['rel_path'] ?: $s['abs_path'], 'original_path' => $s['original_path'],
            'size_bytes' => $s['size_bytes'], 'hash' => $s['hash'], 'hash_kind' => $s['hash_kind'],
            'duration' => $s['duration'], 'end_time' => $s['end_time'], 'start_time' => $s['start_time'],
            'fps_avg' => $s['fps_avg'], 'fps_r' => $s['fps_r'], 'is_vfr' => $bool($s['is_vfr']), 'frame_count' => $s['frame_count'],
            'width' => $s['width'], 'height' => $s['height'], 'sar' => $s['sar'], 'dar' => $s['dar'], 'rotation' => $s['rotation'],
            'video_codec' => $s['vcodec'], 'audio_codec' => $s['acodec'], 'bit_rate' => $s['bit_rate'],
            'has_audio' => $bool($s['has_audio']), 'probe' => $probe, 'has_proxy' => $hasProxy, 'created_at' => $s['created_at'],
            'browser_playable' => $playable,
            'video_url' => "/media/{$this->slug}/video/{$s['id']}",
            'proxy_url' => $hasProxy ? "/media/{$this->slug}/video/{$s['id']}?quality=proxy" : null,
        ];
    }
}
