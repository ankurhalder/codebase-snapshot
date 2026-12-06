/**
 * Slash normalisation without a regular expression.
 *
 * A pattern like /\/+$/ is quadratic on a path made of thousands of slashes: the engine can
 * retry the match at every offset. Paths and ignore patterns are attacker-controlled in a
 * repository, so the replacements must be linear and allocation-free.
 */

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

export function stripLeadingAndTrailingSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 47) start += 1;
  while (end > start && value.charCodeAt(end - 1) === 47) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}
