<?php
declare(strict_types=1);

namespace Cineparse;

/** Read access to the projects directory (same layout and slug rules as src/workspace.js). */
final class Workspace
{
    /** project.sqlite schema version this PHP code was written against (src/db/migrations.js). */
    public const SCHEMA_VERSION = 7;

    public readonly string $root;
    /** @var array<string,Project> */
    private array $open = [];

    public function __construct(private Config $c)
    {
        $this->root = $c->projectsRoot;
    }

    /** slugify(slug) === slug for ASCII slugs: lowercase [a-z0-9_.-], not starting with . or -, max 80. */
    public static function validSlug(string $s): bool
    {
        return (bool) preg_match('/^[a-z0-9_][a-z0-9_.\-]{0,79}$/', $s);
    }

    public function exists(string $slug): bool
    {
        return self::validSlug($slug) && is_file($this->root . '/' . $slug . '/project.sqlite');
    }

    /** @throws Fallback when the project is unknown or its schema is not the one this code understands */
    public function open(string $slug): Project
    {
        if (isset($this->open[$slug])) {
            return $this->open[$slug];
        }
        if (!$this->exists($slug)) {
            throw new Fallback("no project $slug");
        }
        $p = new Project($this->root . '/' . $slug);
        $this->open[$slug] = $p;
        return $p;
    }

    /** @return list<string> */
    public function slugs(): array
    {
        $out = [];
        foreach (scandir($this->root) ?: [] as $name) {
            if ($name !== '.' && $name !== '..' && $this->exists($name)) {
                $out[] = $name;
            }
        }
        return $out;
    }
}
