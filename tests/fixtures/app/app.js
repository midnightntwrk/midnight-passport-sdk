import * as owner from '@passport-internal/owner';
import { browserPlatform } from '@passport-internal/adapter-browser';

export { owner };
export const platform = browserPlatform();
