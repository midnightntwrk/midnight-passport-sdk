import { NameNotRegisteredError } from '../../packages/core/dist/index.js';

/**
 * A name registry in memory. An unknown name throws, as the real registry does.
 * @param {Map<string, string>} entries name to account
 */
export const memoryNames = (entries) => ({
  resolve: async (/** @type {string} */ name) => {
    const account = entries.get(name);
    if (account === undefined) throw new NameNotRegisteredError(name);
    return account;
  },
  namesOf: async (/** @type {string} */ account) =>
    [...entries].filter(([, owner]) => owner === account).map(([name]) => name),
});
