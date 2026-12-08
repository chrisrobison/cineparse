<?php
declare(strict_types=1);

namespace Cineparse;

/** Project, source, shot, run-history and log reads (Phase 2, tranche A). */
return [
    ['GET', '/api/projects', static function (Request $r): array {
        $ws = $r->workspace();
        $list = array_map(static fn ($s) => $ws->open($s)->info(), $ws->slugs());
        usort($list, static fn ($a, $b) => strcmp($b['updated_at'], $a['updated_at']));   // newest first, like workspace.list()
        return ['projects' => $list];
    }],
    ['GET', '/api/projects/:p/sources', static function (Request $r): array {
        $p = $r->project();
        return ['sources' => array_map(static fn ($s) => $p->decoratedSource($s), $p->sources())];
    }],
    ['GET', '/api/projects/:p/sources/:s', static function (Request $r): array {
        $p = $r->project();
        return ['source' => $p->decoratedSource($p->sourceRow($r->params['s']))];
    }],
    ['GET', '/api/projects/:p/shots', static function (Request $r): array {
        $p = $r->project();
        $res = Shots::list($p, $r);
        $sm = [];
        foreach ($p->sources() as $s) {
            $sm[$s['id']] = $s;
        }
        $frames = ($r->query['frames'] ?? null) !== '0';
        return [
            'total' => $res['total'], 'limit' => $res['limit'], 'offset' => $res['offset'],
            'shots' => array_map(static fn ($row) => Shots::json($p, $row, $frames, $sm), $res['rows']),
        ];
    }],
    ['GET', '/api/projects/:p/shots/:id', static function (Request $r): array {
        $p = $r->project();
        $row = $p->db->get('SELECT * FROM shots WHERE id=?', $r->params['id']) ?? throw new Fallback('no shot');
        return ['shot' => Shots::json($p, $row)];
    }],
    ['GET', '/api/projects/:p/stage-runs', static function (Request $r): array {
        $p = $r->project();
        $w = [];
        $a = [];
        foreach (['stage', 'scope', 'status'] as $k) {
            if ($r->q($k)) { $w[] = "$k=?"; $a[] = $r->q($k); }
        }
        $limit = min(Js::numOr($r->query['limit'] ?? null, 100), 1000);
        $rows = $p->db->all('SELECT * FROM stage_runs ' . ($w ? 'WHERE ' . implode(' AND ', $w) : '') . ' ORDER BY id DESC LIMIT ?', ...[...$a, $limit]);
        foreach ($rows as &$row) {
            $row['deps'] = $row['deps'] ? Js::unj($row['deps']) : null;
            $row['output'] = $row['output'] ? Js::unj($row['output']) : null;
        }
        return ['runs' => $rows];
    }],
    ['GET', '/api/projects/:p/log', static function (Request $r): array {
        $p = $r->project();
        $limit = min(Js::numOr($r->query['limit'] ?? null, 100), 1000);
        $since = Js::numOr($r->query['since'] ?? null, 0);
        $type = $r->q('type');
        $rows = $type
            ? $p->db->all('SELECT * FROM events WHERE id>? AND type=? ORDER BY id DESC LIMIT ?', $since, $type, $limit)
            : $p->db->all('SELECT * FROM events WHERE id>? ORDER BY id DESC LIMIT ?', $since, $limit);
        foreach ($rows as &$row) {
            $row['data'] = Js::unj($row['data']);
        }
        return ['events' => array_reverse($rows)];
    }],
];
