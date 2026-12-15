import type { GrantOperation, GrantRecipient, GrantScope } from './grant-scope.js';

export interface ScopeTextOptions {
  /** An IANA zone for the expiry, such as the viewer's zone, or `'UTC'` for a log. */
  readonly timeZone: string;
}

// No on-chain registry names a color or gives its decimals, so the color stays full hex and
// amounts stay in atomic units.
const OPERATION_TEXT: Readonly<Record<GrantOperation, string>> = {
  withdraw_unshielded: 'May withdraw unshielded tokens from the account.',
  withdraw_shielded: 'May withdraw shielded tokens from the account.',
  withdraw_shielded_to_contract: 'May withdraw shielded tokens from the account to a contract.',
};
const RECIPIENT_TEXT: Readonly<Record<GrantRecipient['kind'], string>> = {
  user: 'the user address',
  zswap: 'the shielded key',
  contract: 'the contract',
};
const READ_TEXT =
  'May see every shielded token the account holds, now and later, of every color, until the ' +
  "account's encryption key is rotated, as a revoke does. It keeps what it saw before. The spend " +
  'limits and the end of withdrawals do not limit this.';

const units = (amount: bigint): string =>
  `${amount.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')} atomic units`;

/**
 * Plain English sentences for a scope that `checkGrantScope` accepts, one item each.
 * Throws `RangeError` on a time zone that `Intl` does not know.
 */
export function describeGrantScope(
  scope: GrantScope,
  options: ScopeTextOptions,
): readonly string[] {
  const lines = scope.operations.map((operation) => OPERATION_TEXT[operation]);
  const shielded = scope.operations.some((operation) => operation !== 'withdraw_unshielded');
  if (scope.read) lines.push(shielded ? `${READ_TEXT} Shielded withdrawals need this.` : READ_TEXT);
  const { bounds } = scope;
  if (bounds === undefined) return lines;
  const { recipient, caller, maxCoinValue, expiresAt } = bounds;
  return [
    ...lines,
    `Only tokens of color ${bounds.color}.`,
    recipient === null
      ? 'To any recipient.'
      : `Only to ${RECIPIENT_TEXT[recipient.kind]} ${recipient.value}.`,
    `At most ${units(bounds.perCallCap)} in one call.`,
    `At most ${units(bounds.cap)} in total, for the life of the grant.`,
    shielded
      ? `A shielded withdrawal can use one whole coin of up to ${units(maxCoinValue)}, even when it sends less.`
      : `Shielded coin bound: ${units(maxCoinValue)}. It has no effect, because this grant has no shielded withdrawal.`,
    caller === null
      ? 'Through any caller: the grantee itself or any contract.'
      : `Only through the contract ${caller}. A direct call is refused, and the link between that contract and the account is public.`,
    expiresAt === null
      ? 'Withdrawals never end. They stay allowed until the grant is revoked.'
      : endText(expiresAt, options.timeZone),
  ];
}

function endText(seconds: number, timeZone: string): string {
  const date = new Date(seconds * 1000);
  // Past the range of `Date`, the raw value is still the true end.
  if (Number.isNaN(date.getTime())) return `Withdrawals end at UNIX time ${seconds.toString()}.`;
  // `Intl` drops the seconds, so the text never shows a later end than the chain checks.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((each) => each.type === type)?.value ?? '';
  return `Withdrawals end on ${part('year')}/${part('month')}/${part('day')} at ${part('hour')}:${part('minute')} (${part('timeZoneName')}).`;
}
