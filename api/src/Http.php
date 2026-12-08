<?php
declare(strict_types=1);

namespace Cineparse;

final class Http
{
    /** @param array<string,mixed> $body */
    public static function json(int $status, array $body, array $headers = []): never
    {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        foreach ($headers as $k => $v) {
            header("$k: $v");
        }
        echo json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        exit;
    }

    /** Same error envelope as the Node API: {error:{code,message,details}} */
    public static function error(int $status, string $code, string $message, array $headers = []): never
    {
        self::json($status, ['error' => ['code' => $code, 'message' => $message]], $headers);
    }
}
