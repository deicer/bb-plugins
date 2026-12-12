import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const FAVORITES_TAG = "favorites";

export const favoriteEntrySchema = z.object({
  threadId: z.string().min(1),
  addedAt: z.number().finite().nonnegative(),
});

export const favoritesStateSchema = z.object({
  items: z.array(favoriteEntrySchema),
});

export type FavoriteEntry = z.infer<typeof favoriteEntrySchema>;
export type FavoritesState = z.infer<typeof favoritesStateSchema>;

export const rpcContract = defineRpcContract({
  favorites_list: {
    input: z.null(),
    output: favoritesStateSchema,
    tags: () => [FAVORITES_TAG],
  },
  favorites_toggle: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({
      favorited: z.boolean(),
      items: z.array(favoriteEntrySchema),
    }),
  },
  favorites_set: {
    input: z.object({
      threadIds: z.array(z.string().min(1)).max(500),
      favorited: z.boolean(),
    }).strict(),
    output: favoritesStateSchema,
  },
});
