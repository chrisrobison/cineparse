<?php
declare(strict_types=1);

namespace Cineparse;

/** Thin read-only SQLite wrapper (the Node worker owns migrations and, until Phase 3, all writes). */
final class Db
{
    private \PDO $pdo;
    /** @var array<string,\PDOStatement> */
    private array $stmts = [];

    public function __construct(string $file, bool $readonly = true)
    {
        $attr = class_exists(\Pdo\Sqlite::class) ? \Pdo\Sqlite::ATTR_OPEN_FLAGS : \PDO::SQLITE_ATTR_OPEN_FLAGS;
        $ro = class_exists(\Pdo\Sqlite::class) ? \Pdo\Sqlite::OPEN_READONLY : \PDO::SQLITE_OPEN_READONLY;
        $opts = [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION, \PDO::ATTR_DEFAULT_FETCH_MODE => \PDO::FETCH_ASSOC];
        if ($readonly) {
            $opts[$attr] = $ro;
        }
        $this->pdo = new \PDO('sqlite:' . $file, null, null, $opts);
        $this->pdo->exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    }

    private function stmt(string $sql): \PDOStatement
    {
        return $this->stmts[$sql] ??= $this->pdo->prepare($sql);
    }

    /** @return list<array<string,mixed>> */
    public function all(string $sql, mixed ...$p): array
    {
        $s = $this->stmt($sql);
        $s->execute(array_values($p));
        return $s->fetchAll();
    }

    /** @return array<string,mixed>|null */
    public function get(string $sql, mixed ...$p): ?array
    {
        $r = $this->all($sql, ...$p);
        return $r[0] ?? null;
    }
}
