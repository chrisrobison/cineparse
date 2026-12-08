<?php
declare(strict_types=1);

namespace Cineparse;

/**
 * Routes answered by PHP itself: [method, pattern, handler(Request): array body].
 * A handler throws Fallback when unsure; the request then goes to the Node worker.
 * Everything not listed here is forwarded to Node. docs/API.md is the contract for both.
 */
return array_merge(
    [
        ['GET', '/api/worker/status', static function (Request $r): array {
            $h = $r->worker->health();
            return [
                'running' => $h !== null, 'url' => $r->config->workerUrl(), 'health' => $h,
                'wake_file' => $r->config->wakeFile, 'php' => PHP_VERSION,
            ];
        }],
    ],
    require __DIR__ . '/routes/core.php',
    require __DIR__ . '/routes/semantic.php',
    require __DIR__ . '/routes/production.php',
);
