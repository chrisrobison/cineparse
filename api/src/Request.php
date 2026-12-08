<?php
declare(strict_types=1);

namespace Cineparse;

/** What a PHP-owned route handler receives. */
final class Request
{
    /** @var array<string,string> */
    public array $params = [];
    /** @var array<string,string> last value wins, like Object.fromEntries(url.searchParams) */
    public readonly array $query;
    private ?Workspace $ws = null;

    public function __construct(
        public readonly Config $config,
        public readonly Worker $worker,
        public readonly string $method,
        public readonly string $path,
    ) {
        $q = [];
        foreach (explode('&', (string) ($_SERVER['QUERY_STRING'] ?? '')) as $pair) {
            if ($pair === '') {
                continue;
            }
            [$k, $v] = array_pad(explode('=', $pair, 2), 2, '');
            $q[urldecode($k)] = urldecode($v);
        }
        $this->query = $q;
    }

    public function workspace(): Workspace
    {
        return $this->ws ??= new Workspace($this->config);
    }

    public function project(): Project
    {
        return $this->workspace()->open($this->params['p'] ?? throw new Fallback('no project param'));
    }

    /** query value that is present and non-empty (JS truthiness of a string) */
    public function q(string $k): ?string
    {
        $v = $this->query[$k] ?? null;
        return ($v === null || $v === '') ? null : $v;
    }

    /** Number(query[k]); falls back to Node when it is not numeric (NaN) */
    public function num(string $k): int|float
    {
        $v = $this->query[$k];
        if ($v === '') {
            return 0;
        }
        if (!is_numeric($v)) {
            throw new Fallback("non-numeric $k");
        }
        return $v + 0;
    }
}
