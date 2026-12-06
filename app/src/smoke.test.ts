import { expect, it } from 'vitest';
import { APP_NAME } from '@ensem/shared';

it('runs @ensem/app tests in a jsdom environment', () => {
  expect(APP_NAME).toBe('Ensem');
  expect(typeof window).toBe('object');
  expect(typeof document.createElement).toBe('function');
});
