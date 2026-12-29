import { z } from 'zod';

export const agentNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
