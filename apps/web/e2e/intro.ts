import { webOrigin } from './origin.js';
export const introKey = 'teamhub.aboutDataIntroShown';

export const introStorageState = {
  cookies: [],
  origins: [
    {
      origin: webOrigin,
      localStorage: [{ name: introKey, value: '1' }],
    },
  ],
};
