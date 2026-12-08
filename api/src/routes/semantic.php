<?php
declare(strict_types=1);

namespace Cineparse;

/** Scenes, sequences, catalog, dialogue and audit reads (Phase 2, tranche B). Static paths come before :id patterns. */
return [
    ['GET', '/api/projects/:p/scenes', static function (Request $r): array {
        $p = $r->project();
        return [
            'scenes' => Scenes::list($p, $r->q('source'), $r->q('sequence'), ($r->query['include_merged'] ?? '') === 'true', ($r->query['detail'] ?? '') === '1'),
            'unassigned_shots' => count(Scenes::unassigned($p)),
        ];
    }],
    ['GET', '/api/projects/:p/scenes/boundaries', static function (Request $r): array {
        $p = $r->project();
        $w = [];
        $a = [];
        if ($r->q('source')) { $w[] = 'source_id=?'; $a[] = $r->q('source'); }
        if ($r->q('decision')) { $w[] = 'decision=?'; $a[] = $r->q('decision'); }
        $rows = $p->db->all('SELECT * FROM scene_boundaries ' . ($w ? 'WHERE ' . implode(' AND ', $w) : '') . ' ORDER BY source_id, rowid', ...$a);
        return ['boundaries' => array_map(static fn ($b) => [
            'shot_id' => $b['shot_id'], 'prev_shot_id' => $b['prev_shot_id'], 'source_id' => $b['source_id'], 'score' => $b['score'],
            'threshold' => $b['threshold'], 'decision' => $b['decision'], 'reasons' => Js::unj($b['reasons'], []),
        ], $rows)];
    }],
    ['GET', '/api/projects/:p/scenes/unassigned', static fn (Request $r): array => ['shots' => Scenes::unassigned($r->project())]],
    ['GET', '/api/projects/:p/scenes/:id', static function (Request $r): array {
        $p = $r->project();
        $sc = Scenes::require($p, $r->params['id']);
        return ['scene' => Scenes::view($p, $sc, true), 'resolved_id' => Scenes::resolve($p, $r->params['id'])];
    }],
    ['GET', '/api/projects/:p/sequences', static fn (Request $r): array => ['sequences' => Scenes::sequences($r->project())]],

    ['GET', '/api/projects/:p/catalog/assets', static function (Request $r): array {
        return ['assets' => Catalog::list($r->project(), $r), 'types' => Catalog::TYPES];
    }],
    ['GET', '/api/projects/:p/catalog/auto-merges', static fn (Request $r): array => ['merges' => Catalog::merges($r->project(), $r)]],
    ['GET', '/api/projects/:p/catalog/proposals', static fn (Request $r): array => ['proposals' => Catalog::proposals($r->project(), $r->q('status'), $r->q('type'), $r->q('asset'))]],
    ['GET', '/api/projects/:p/catalog/aliases', static fn (Request $r): array => ['aliases' => Catalog::aliasMap($r->project())]],
    ['GET', '/api/projects/:p/catalog/assets/:id/history', static function (Request $r): array {
        $p = $r->project();
        return ['history' => Catalog::audit($p, 'asset', Catalog::resolveId($p, $r->params['id']), Js::numOr($r->query['limit'] ?? null, 100))];
    }],
    ['GET', '/api/projects/:p/catalog/assets/:id', static function (Request $r): array {
        $p = $r->project();
        $a = Catalog::require($p, $r->params['id']);
        return ['asset' => Catalog::view($p, $a, true), 'resolved_id' => Catalog::resolveId($p, $r->params['id'])];
    }],

    ['GET', '/api/projects/:p/dialogue', static fn (Request $r): array => Dialogue::list($r->project(), $r)],
    ['GET', '/api/projects/:p/speakers', static fn (Request $r): array => ['speakers' => Dialogue::speakers($r->project(), $r->q('source'))]],
    ['GET', '/api/projects/:p/audit', static function (Request $r): array {
        return ['entries' => Catalog::audit($r->project(), $r->q('entity_type'), $r->q('entity_id'), Js::numOr($r->query['limit'] ?? null, 100))];
    }],
];
