import { z } from 'zod';

export const normalizedUuid = z.uuid().toLowerCase();
