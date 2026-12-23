import { z } from 'zod';
export const WORK_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

export const workIdSchema = z.string().regex(WORK_ID_PATTERN);
