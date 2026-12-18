import { z } from 'zod';

export const FavoriteSchema = z.object({
  // songId: z.string().length(8), // Enforce that 8-char string length
  path: z.string(),
  mtime: z.number().int().nonnegative(), // Unix timestamp in seconds
});

export const FavoritesSchema = z.array(FavoriteSchema);

export const SettingsSchema = z.object({
  // Explicitly defined "Global" settings
  showPlayerSettings: z.boolean().default(true),
  showVisualizer: z.boolean().default(false),
  theme: z.string().max(20).default('msdos'),
  tempo: z.number().min(0.1).max(2).default(1),
  silenceDuration: z.number().min(-1).max(60).default(-1),
  headphoneMode: z.string().max(40).default('none'),
  headphoneMix: z.number().min(0).max(1).default(1),
}).catchall(
  z.union([z.string(), z.number(), z.boolean()])
);

export const PlaybackSchema = z.object({
  songId: z.string().length(8),
  userId: z.string().optional(),
  durationMs: z.number().int().nonnegative().default(0),
});
