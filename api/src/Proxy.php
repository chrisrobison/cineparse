<?php
declare(strict_types=1);

namespace Cineparse;

/** Streams one request through to the Node worker and streams the answer back (no buffering of bodies). */
final class Proxy
{
    private const REQUEST_HEADERS = [
        'content-type' => 'Content-Type', 'accept' => 'Accept', 'if-none-match' => 'If-None-Match',
        'if-modified-since' => 'If-Modified-Since', 'range' => 'Range', 'if-range' => 'If-Range',
        'last-event-id' => 'Last-Event-ID',
    ];
    private const RESPONSE_HEADERS = [
        'content-type', 'content-length', 'content-disposition', 'cache-control', 'etag', 'last-modified',
        'accept-ranges', 'content-range', 'x-content-type-options', 'retry-after',
    ];

    public function __construct(private Config $c)
    {
    }

    public function forward(): void
    {
        @set_time_limit(0);
        ignore_user_abort(false);
        while (ob_get_level() > 0) {
            ob_end_clean();
        }
        $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
        $uri = $_SERVER['REQUEST_URI'] ?? '/';
        $url = $this->c->workerUrl() . $uri;

        $headers = [];
        foreach (getallheaders() as $name => $value) {
            $key = strtolower($name);
            if (isset(self::REQUEST_HEADERS[$key])) {
                $headers[] = self::REQUEST_HEADERS[$key] . ': ' . $value;
            }
        }
        $headers[] = 'X-Forwarded-By: cineparse-php';
        $headers[] = 'Expect:';

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_TIMEOUT => 0,
            CURLOPT_NOSIGNAL => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_RETURNTRANSFER => false,
        ]);
        if ($method === 'HEAD') {
            curl_setopt($ch, CURLOPT_NOBODY, true);
        }

        $len = (int) ($_SERVER['CONTENT_LENGTH'] ?? 0);
        $in = null;
        if ($len > 0 && !in_array($method, ['GET', 'HEAD'], true)) {
            $in = fopen('php://input', 'rb');
            curl_setopt_array($ch, [
                CURLOPT_UPLOAD => true,
                CURLOPT_INFILESIZE => $len,
                CURLOPT_READFUNCTION => static fn ($c, $fp, $max) => (string) fread($in, $max),
            ]);
            // CURLOPT_UPLOAD forces PUT; the real method is restored through CUSTOMREQUEST.
        } elseif (!in_array($method, ['GET', 'HEAD'], true)) {
            curl_setopt($ch, CURLOPT_POSTFIELDS, '');
        }

        header('X-Served-By: node');
        $started = false;
        $status = 502;
        curl_setopt($ch, CURLOPT_HEADERFUNCTION, static function ($c, string $line) use (&$started, &$status): int {
            $n = strlen($line);
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', $line, $m)) {
                $status = (int) $m[1];
                $started = false;
                return $n;
            }
            $t = trim($line);
            if ($t === '') {
                return $n;
            }
            $pos = strpos($t, ':');
            if ($pos === false) {
                return $n;
            }
            $name = strtolower(trim(substr($t, 0, $pos)));
            if (in_array($name, self::RESPONSE_HEADERS, true)) {
                header(trim(substr($t, 0, $pos)) . ': ' . trim(substr($t, $pos + 1)), true);
            }
            return $n;
        });
        curl_setopt($ch, CURLOPT_WRITEFUNCTION, static function ($c, string $chunk) use (&$started, &$status): int {
            if (!$started) {
                http_response_code($status);
                $started = true;
            }
            echo $chunk;
            flush();
            return connection_aborted() ? 0 : strlen($chunk);
        });

        $ok = curl_exec($ch);
        $errno = curl_errno($ch);
        $err = curl_error($ch);
        if ($ok !== false && !$started) {
            http_response_code($status); // empty body (204/304/HEAD)
            $started = true;
        }
        if ($in) {
            fclose($in);
        }
        if ($ok === false && !$started) {
            Http::error(502, 'WORKER_UNAVAILABLE', "The worker did not answer ($err, curl $errno)", ['Retry-After' => '2']);
        }
    }
}
