<?php
/**
 * API front controller. Apache sends every /api/* request here (except /api/events and /media/*, which are
 * proxied straight to the worker). PHP-owned routes are registered in api/src/routes.php; everything else is
 * forwarded to the Node worker, which PHP first makes sure is running.
 */
declare(strict_types=1);

namespace Cineparse;

// An API must never emit PHP warnings into JSON or media bodies.
ini_set('display_errors', '0');
error_reporting(E_ALL);

require_once __DIR__ . '/../src/Config.php';
require_once __DIR__ . '/../src/Http.php';
require_once __DIR__ . '/../src/Worker.php';
require_once __DIR__ . '/../src/Proxy.php';

$config = new Config();
$worker = new Worker($config);

// --- same-origin guard (mirrors the Node server): only local Host names, and no cross-origin writes
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$hostHeader = strtolower($_SERVER['HTTP_HOST'] ?? '');
$hostName = str_starts_with($hostHeader, '[')
    ? substr($hostHeader, 0, (int) strpos($hostHeader, ']') + 1)
    : explode(':', $hostHeader)[0];
if ($hostHeader === '' || !in_array($hostName, array_merge(['127.0.0.1', 'localhost', '[::1]'], $config->extraHosts), true)) {
    Http::error(403, 'FORBIDDEN', 'Invalid Host header');
}
$origin = $_SERVER['HTTP_ORIGIN'] ?? '';
if ($origin !== '' && !in_array($method, ['GET', 'HEAD'], true)) {
    $oh = parse_url($origin, PHP_URL_HOST) !== null
        ? strtolower((string) parse_url($origin, PHP_URL_HOST)) . (parse_url($origin, PHP_URL_PORT) ? ':' . parse_url($origin, PHP_URL_PORT) : '')
        : '';
    if ($oh !== $hostHeader) {
        Http::error(403, 'FORBIDDEN', 'Cross-origin request rejected');
    }
}

// Apache's ErrorDocument 503 (worker down on a proxied path) re-enters here as /api/_wake.
$path = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$path = rtrim($path, '/') ?: '/';
if (str_starts_with($path, '/api/_wake') || ($_SERVER['REDIRECT_STATUS'] ?? '') === '503') {
    $worker->wake();
    Http::error(503, 'WORKER_STARTING', 'The worker is starting; retry in a moment', ['Retry-After' => '2']);
}

// --- PHP-owned routes (Router + Request); a Fallback exception means "let Node answer"
require_once __DIR__ . '/../src/Fallback.php';
require_once __DIR__ . '/../src/Js.php';
require_once __DIR__ . '/../src/Db.php';
require_once __DIR__ . '/../src/Workspace.php';
require_once __DIR__ . '/../src/Project.php';
require_once __DIR__ . '/../src/Request.php';
require_once __DIR__ . '/../src/Shots.php';
require_once __DIR__ . '/../src/Catalog.php';
require_once __DIR__ . '/../src/Scenes.php';
require_once __DIR__ . '/../src/Dialogue.php';
require_once __DIR__ . '/../src/Media.php';
require_once __DIR__ . '/../src/Router.php';

$router = new Router(require __DIR__ . '/../src/routes.php');
if ($hit = $router->match($method, $path)) {
    [$handler, $params] = $hit;
    $request = new Request($config, $worker, $method, $path);
    $request->params = $params;
    try {
        $body = $handler($request);
        header('X-Served-By: php');
        Http::json(200, $body);
    } catch (Fallback) {
        // fall through to the worker
    } catch (\Throwable $e) {
        error_log('cineparse php route failed, falling back to node: ' . $e->getMessage());
    }
}

// --- everything else: ensure the worker is up, then forward
if (!$worker->ensure()) {
    Http::error(503, 'WORKER_UNAVAILABLE', 'The worker could not be started. Check run/worker.log and `launchctl list com.cineparse.worker`.', ['Retry-After' => '5']);
}
(new Proxy($config))->forward();
