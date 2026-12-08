<?php
declare(strict_types=1);

namespace Cineparse;

/** Tiny pattern router: '/api/projects/:p/shots/:id'. Handlers return the JSON body (array) or throw Fallback. */
final class Router
{
    /** @var list<array{string,string,array<int,string>,callable}> */
    private array $routes = [];

    /** @param list<array{0:string,1:string,2:callable}> $defs */
    public function __construct(array $defs)
    {
        foreach ($defs as [$method, $pattern, $handler]) {
            $keys = [];
            $re = '#^' . preg_replace_callback('/:(\w+)/', static function ($m) use (&$keys) {
                $keys[] = $m[1];
                return '([^/]+)';
            }, $pattern) . '/?$#';
            $this->routes[] = [$method, $re, $keys, $handler];
        }
    }

    /** @return array{callable,array<string,string>}|null */
    public function match(string $method, string $path): ?array
    {
        foreach ($this->routes as [$m, $re, $keys, $handler]) {
            if ($m === $method && preg_match($re, $path, $mm)) {
                $params = [];
                foreach ($keys as $i => $k) {
                    $params[$k] = rawurldecode($mm[$i + 1]);
                }
                return [$handler, $params];
            }
        }
        return null;
    }
}
