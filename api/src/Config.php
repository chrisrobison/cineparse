<?php
declare(strict_types=1);

namespace Cineparse;

/** Runtime settings. Defaults can be overridden by run/config.json (written by deploy/install.sh). */
final class Config
{
    public readonly string $root;
    public readonly string $runDir;
    public readonly string $projectsRoot;
    public readonly string $wakeFile;
    public readonly string $workerHost;
    public readonly int $workerPort;
    /** @var list<string> extra Host header names accepted besides localhost / 127.0.0.1 / ::1 */
    public readonly array $extraHosts;
    public readonly float $startTimeout;

    public function __construct()
    {
        $this->root = dirname(__DIR__, 2);
        $this->runDir = $this->root . '/run';
        $o = [];
        $file = $this->runDir . '/config.json';
        if (is_readable($file)) {
            $j = json_decode((string) file_get_contents($file), true);
            if (is_array($j)) {
                $o = $j;
            }
        }
        $this->projectsRoot = rtrim((string) ($o['projects_root'] ?? (getenv('VIDEO_STUDIO_PROJECTS') ?: $this->root . '/projects')), '/');
        $this->wakeFile = (string) ($o['wake_file'] ?? $this->runDir . '/wake');
        $this->workerHost = (string) ($o['worker_host'] ?? '127.0.0.1');
        $this->workerPort = (int) ($o['worker_port'] ?? 8787);
        $this->extraHosts = array_values(array_map('strtolower', (array) ($o['extra_hosts'] ?? [])));
        $this->startTimeout = (float) ($o['start_timeout'] ?? 25.0);
    }

    public function workerUrl(): string
    {
        return 'http://' . $this->workerHost . ':' . $this->workerPort;
    }
}
