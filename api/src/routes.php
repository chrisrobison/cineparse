<?php
declare(strict_types=1);

namespace Cineparse;

/**
 * Routes answered by PHP itself: [method, exact path, handler(Config, Worker)].
 * Phase 2/3 move more of the API (read-only, then simple writes) here.
 */
return [
    ['GET', '/api/worker/status', static function (Config $c, Worker $w): void {
        $h = $w->health();
        Http::json(200, [
            'running' => $h !== null,
            'url' => $c->workerUrl(),
            'health' => $h,
            'wake_file' => $c->wakeFile,
            'php' => PHP_VERSION,
        ]);
    }],
    ['POST', '/api/worker/start', static function (Config $c, Worker $w): void {
        $up = $w->ensure();
        Http::json($up ? 200 : 503, ['running' => $up, 'health' => $w->health()]);
    }],
];
