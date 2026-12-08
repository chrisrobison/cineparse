<?php
declare(strict_types=1);

namespace Cineparse;

/** Helpers that reproduce the JavaScript behaviour the Node API relies on, so PHP output matches it. */
final class Js
{
    /** Math.round: halves round toward +infinity. */
    public static function round(float $x): float
    {
        return floor($x + 0.5);
    }

    public static function round6(float|int|null $n): float|int|null
    {
        return $n === null ? null : self::round((float) $n * 1e6) / 1e6;
    }

    /** seconds -> HH:MM:SS.mmm (util/time.js timecode) */
    public static function timecode(float|int|null $sec): string
    {
        if ($sec === null || is_nan((float) $sec)) {
            return '';
        }
        $neg = $sec < 0;
        $sec = abs((float) $sec);
        $total = (int) self::round($sec * 1000);
        $h = intdiv($total, 3600000);
        $m = intdiv($total, 60000) % 60;
        $s = intdiv($total, 1000) % 60;
        $f = $total % 1000;
        return sprintf('%s%02d:%02d:%02d.%03d', $neg ? '-' : '', $h, $m, $s, $f);
    }

    /** Number(v) || default  (NaN and 0 are falsy) */
    public static function numOr(mixed $v, int|float $default): int|float
    {
        if ($v === null || $v === '') {
            return $default;
        }
        if (!is_numeric($v)) {
            return $default;
        }
        $n = $v + 0;
        return $n == 0 ? $default : $n;
    }

    /** JSON.parse(s) for a stored column; objects stay objects ({} vs []). */
    public static function unj(?string $s, mixed $default = null): mixed
    {
        if ($s === null) {
            return $default;
        }
        try {
            return json_decode($s, false, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return $default;
        }
    }

    /** JSON.stringify-like output (no escaped slashes/unicode). */
    public static function encode(mixed $v): string
    {
        return json_encode($v, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR | JSON_PARTIAL_OUTPUT_ON_ERROR);
    }
}
