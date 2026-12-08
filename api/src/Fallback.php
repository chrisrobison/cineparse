<?php
declare(strict_types=1);

namespace Cineparse;

/**
 * Thrown by a PHP-owned route when it is not sure of its answer (unknown project, odd input, unsupported
 * schema version...). The front controller then forwards the request to the Node worker, so error responses
 * always come from the original implementation and PHP only ever returns a normal success result.
 */
final class Fallback extends \RuntimeException
{
}
