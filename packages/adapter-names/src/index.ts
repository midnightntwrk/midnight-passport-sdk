import type { Names } from '@midnight-ntwrk/mn-passport-core';
import { createNamesWith, type NamesOptions } from './names.js';

/** Loads the name SDK at the first call that needs it. */
export const createNames = (options: NamesOptions): Names =>
  createNamesWith(() => import('@midnames/sdk'), options);

export type { NamesOptions, NamesWriteOptions } from './names.js';
export type { WriteSeams } from './providers.js';
