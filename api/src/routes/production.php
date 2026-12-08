<?php
declare(strict_types=1);

namespace Cineparse;

/** Takes, media and series-link reads (Phase 2, tranche C). */
return [
    ['GET', '/api/projects/:p/takes', static function (Request $r): array {
        return ['takes' => Media::listTakes($r->project(), $r->q('shot'), $r->q('kind'), $r->q('status'), array_key_exists('chosen', $r->query) ? $r->query['chosen'] : null)];
    }],
    ['GET', '/api/projects/:p/takes/:id', static function (Request $r): array {
        $p = $r->project();
        $t = $p->db->get('SELECT * FROM takes WHERE id=?', $r->params['id']) ?? throw new Fallback('no take');
        return ['take' => Media::takeView($p, $t)];
    }],
    ['GET', '/api/projects/:p/shots/:shot/takes', static function (Request $r): array {
        $p = $r->project();
        $p->db->get('SELECT 1 FROM shots WHERE id=?', $r->params['shot']) ?? throw new Fallback('no shot');
        $takes = Media::listTakes($p, $r->params['shot'], null, null, null);
        $pick = static function (string $kind) use ($takes): ?array {
            foreach ($takes as $t) {
                if ($t['kind'] === $kind && $t['chosen']) {
                    return $t;
                }
            }
            return null;
        };
        return ['shot_id' => $r->params['shot'], 'takes' => $takes, 'chosen' => ['keyframe' => $pick('keyframe'), 'video' => $pick('video')]];
    }],
    ['GET', '/api/projects/:p/media', static fn (Request $r): array => Media::listMedia($r->project(), $r)],
    ['GET', '/api/projects/:p/media/:id', static function (Request $r): array {
        $p = $r->project();
        $m = $p->db->get('SELECT * FROM media WHERE id=?', $r->params['id']) ?? throw new Fallback('no media');
        $view = Media::mediaView($p, $m);
        $view['takes'] = array_map(static fn ($t) => Media::takeView($p, $t), $p->db->all('SELECT * FROM takes WHERE media_id=?', $r->params['id']));
        return ['media' => $view];
    }],
    ['GET', '/api/projects/:p/series/links', static function (Request $r): array {
        $rows = $r->project()->db->all('SELECT * FROM series_links ORDER BY stable_id');
        return ['links' => array_map(static fn ($x) => [
            'stable_id' => $x['stable_id'], 'asset_id' => $x['asset_id'], 'kind' => $x['kind'], 'origin' => $x['origin'], 'updated_at' => $x['updated_at'],
        ], $rows)];
    }],
];
