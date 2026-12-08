<?php
declare(strict_types=1);

namespace Cineparse;

/**
 * The Node worker (long-running jobs, SSE, media). PHP never spawns it directly: this process runs as the web
 * user, but the worker must run as the real user (claude / codex logins, keychain). Instead PHP writes the
 * wake file, which a per-user launchd agent watches (WatchPaths) and answers by starting the worker.
 */
final class Worker
{
    public function __construct(private Config $c)
    {
    }

    /** @return array<string,mixed>|null health payload, or null when the worker does not answer */
    public function health(int $timeoutMs = 600): ?array
    {
        $ch = curl_init($this->c->workerUrl() . '/api/health');
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT_MS => min($timeoutMs, 400),
            CURLOPT_TIMEOUT_MS => $timeoutMs,
            CURLOPT_NOSIGNAL => true,
        ]);
        $body = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        if ($body === false || $code !== 200) {
            return null;
        }
        $j = json_decode((string) $body, true);
        return is_array($j) ? $j : ['ok' => true];
    }

    /** Ask launchd (via the watched file) to start the worker. */
    public function wake(): bool
    {
        return @file_put_contents($this->c->wakeFile, sprintf("%.3f\n", microtime(true))) !== false;
    }

    /** Make sure the worker answers, starting it if needed. One starter at a time (flock). */
    public function ensure(?float $timeout = null): bool
    {
        if ($this->health() !== null) {
            return true;
        }
        $timeout ??= $this->c->startTimeout;
        $deadline = microtime(true) + $timeout;
        $lock = @fopen(sys_get_temp_dir() . '/cineparse-worker-start.lock', 'c');
        $haveLock = false;
        if ($lock !== false) {
            while (!($haveLock = flock($lock, LOCK_EX | LOCK_NB)) && microtime(true) < $deadline) {
                usleep(100_000);
                if ($this->health() !== null) {
                    fclose($lock);
                    return true;
                }
            }
        }
        try {
            if ($this->health() !== null) {
                return true;
            }
            $lastWake = 0.0;
            while (microtime(true) < $deadline) {
                if (microtime(true) - $lastWake > 5.0) {
                    $this->wake();
                    $lastWake = microtime(true);
                }
                usleep(150_000);
                if ($this->health(800) !== null) {
                    return true;
                }
            }
            return false;
        } finally {
            if ($lock !== false) {
                if ($haveLock) {
                    flock($lock, LOCK_UN);
                }
                fclose($lock);
            }
        }
    }
}
