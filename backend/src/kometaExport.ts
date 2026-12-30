import fs from 'fs';
import path from 'path';
import pool from './db';
import { createList, syncList, MdbListNotFoundError } from './mdblist';
import {
  fetchPlexCollectionsByLabel,
  deletePlexCollection,
  resolveMoviesSectionId,
} from './plexClient';

/** Label applied to every Kometa-managed collection so the reconciler can find them. */
export const MOVIENIGHT_PLEX_LABEL = 'MovieNight';

export interface ExportListResult {
  name: string;
  type: 'combined' | 'solo';
  movieCount: number;
  mdblistUrl: string | null;
}

export interface ExportOptions {
  collectionsPath: string | null; // null = skip file writing (dev mode)
  mdblistApiKey: string;
  namePrefix: string; // '' in prod, '[DEV] ' in dev
  environment: string; // 'production' | 'development'
}

export interface ExportResult {
  filePath: string | null;
  yamlContent: string;
  lists: ExportListResult[];
}

interface ConnectionPair {
  connectionId: number;
  userAId: number;
  userAName: string;
  userBId: number;
  userBName: string;
}

interface UserWithConnections {
  id: number;
  name: string;
}

function displayName(row: { display_name: string | null; username: string }): string {
  return row.display_name || row.username;
}

/** Get all accepted connections with user display names, sorted alphabetically by pair name. */
async function getAcceptedConnections(): Promise<ConnectionPair[]> {
  const result = await pool.query(
    `SELECT uc.id AS connection_id,
            u1.id AS u1_id, u1.display_name AS u1_display, u1.username AS u1_username,
            u2.id AS u2_id, u2.display_name AS u2_display, u2.username AS u2_username
     FROM user_connections uc
     JOIN users u1 ON u1.id = uc.requester_id
     JOIN users u2 ON u2.id = uc.addressee_id
     WHERE uc.status = 'accepted'
     ORDER BY uc.id`,
  );

  return result.rows.map((r: any) => {
    const nameA = displayName({ display_name: r.u1_display, username: r.u1_username });
    const nameB = displayName({ display_name: r.u2_display, username: r.u2_username });
    // Sort alphabetically for consistent naming
    if (nameA.localeCompare(nameB) <= 0) {
      return {
        connectionId: r.connection_id,
        userAId: r.u1_id,
        userAName: nameA,
        userBId: r.u2_id,
        userBName: nameB,
      };
    }
    return {
      connectionId: r.connection_id,
      userAId: r.u2_id,
      userAName: nameB,
      userBId: r.u1_id,
      userBName: nameA,
    };
  });
}

/** Get all distinct users who have at least one accepted connection. */
async function getUsersWithConnections(): Promise<UserWithConnections[]> {
  const result = await pool.query(
    `SELECT DISTINCT u.id, u.display_name, u.username
     FROM users u
     WHERE EXISTS (
       SELECT 1 FROM user_connections uc
       WHERE uc.status = 'accepted'
         AND (uc.requester_id = u.id OR uc.addressee_id = u.id)
     )
     ORDER BY u.id`,
  );
  return result.rows.map((r: any) => ({
    id: r.id,
    name: displayName(r),
  }));
}

/**
 * Get combined list TMDB IDs for a pair of users.
 * Symmetric: excludes movies either user has passed on.
 */
async function getCombinedTmdbIds(userAId: number, userBId: number): Promise<number[]> {
  const result = await pool.query(
    `SELECT m.tmdb_id,
            CASE
              WHEN ume_a.elo_rating IS NOT NULL AND ume_b.elo_rating IS NOT NULL
              THEN (ume_a.elo_rating + ume_b.elo_rating) / 2
              ELSE COALESCE(ume_a.elo_rating, ume_b.elo_rating)
            END AS combined_elo,
            (ume_a.elo_rating IS NOT NULL AND ume_b.elo_rating IS NOT NULL) AS both_rated
     FROM movies m
     LEFT JOIN user_movie_elo ume_a ON ume_a.movie_id = m.id AND ume_a.user_id = $1
     LEFT JOIN user_movie_elo ume_b ON ume_b.movie_id = m.id AND ume_b.user_id = $2
     LEFT JOIN movie_interest mi_a ON mi_a.movie_id = m.id AND mi_a.user_id = $1
     LEFT JOIN movie_interest mi_b ON mi_b.movie_id = m.id AND mi_b.user_id = $2
     WHERE m.watched_at IS NULL
       AND m.tmdb_id IS NOT NULL AND m.tmdb_id > 0
       AND (ume_a.elo_rating IS NOT NULL OR ume_b.elo_rating IS NOT NULL)
       AND (mi_a.interested IS NULL OR mi_a.interested = true)
       AND (mi_b.interested IS NULL OR mi_b.interested = true)
     ORDER BY both_rated DESC, combined_elo DESC`,
    [userAId, userBId],
  );
  return result.rows.map((r: any) => r.tmdb_id);
}

/**
 * Get solo list TMDB IDs for a user.
 * Movies the user added where ALL their connections passed.
 */
async function getSoloTmdbIds(userId: number): Promise<number[]> {
  const result = await pool.query(
    `WITH my_connections AS (
       SELECT CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS other_id
       FROM user_connections
       WHERE status = 'accepted'
         AND (requester_id = $1 OR addressee_id = $1)
     )
     SELECT m.tmdb_id
     FROM movies m
     WHERE m.requested_by = $1
       AND m.watched_at IS NULL
       AND m.tmdb_id IS NOT NULL AND m.tmdb_id > 0
       AND (SELECT COUNT(*) FROM my_connections) > 0
       AND NOT EXISTS (
         SELECT 1 FROM my_connections mc
         WHERE NOT EXISTS (
           SELECT 1 FROM movie_interest mi
           WHERE mi.movie_id = m.id AND mi.user_id = mc.other_id AND mi.interested = false
         )
       )
     ORDER BY m.date_submitted DESC`,
    [userId],
  );
  return result.rows.map((r: any) => r.tmdb_id);
}

// Lists are scoped per content kind; this export only handles movies today.
const LIST_KIND = 'movie';

/** Get or create an MDBList list for a given type/ref/environment, persisting in kometa_mdblist_lists. */
async function getOrCreateMdbList(
  apiKey: string,
  listType: string,
  refId: number,
  name: string,
  environment: string,
): Promise<{ listId: number; listUrl: string }> {
  const existing = await pool.query(
    'SELECT mdblist_list_id, mdblist_list_url FROM kometa_mdblist_lists WHERE list_type = $1 AND ref_id = $2 AND environment = $3 AND kind = $4',
    [listType, refId, environment, LIST_KIND],
  );

  if (existing.rows.length > 0 && existing.rows[0].mdblist_list_id) {
    return {
      listId: existing.rows[0].mdblist_list_id,
      listUrl: existing.rows[0].mdblist_list_url,
    };
  }

  return createAndStoreMdbList(apiKey, listType, refId, name, environment);
}

/** Create a fresh MDBList list and upsert its id/url into kometa_mdblist_lists. */
async function createAndStoreMdbList(
  apiKey: string,
  listType: string,
  refId: number,
  name: string,
  environment: string,
): Promise<{ listId: number; listUrl: string }> {
  const listInfo = await createList(apiKey, name);

  await pool.query(
    `INSERT INTO kometa_mdblist_lists (list_type, ref_id, list_name, mdblist_list_id, mdblist_list_url, environment, kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (list_type, ref_id, environment, kind) DO UPDATE
       SET mdblist_list_id = $4, mdblist_list_url = $5, list_name = $3, updated_at = NOW()`,
    [listType, refId, name, listInfo.id, listInfo.url, environment, LIST_KIND],
  );

  return { listId: listInfo.id, listUrl: listInfo.url };
}

/**
 * Look up an already-persisted MDBList list, or return null if none. Used when
 * a list's TMDB IDs are empty to decide between clearing the existing list and
 * skipping (avoiding pointless empty list creation on MDBList).
 */
async function findExistingMdbList(
  listType: string,
  refId: number,
  environment: string,
): Promise<{ listId: number; listUrl: string } | null> {
  const result = await pool.query(
    'SELECT mdblist_list_id, mdblist_list_url FROM kometa_mdblist_lists WHERE list_type = $1 AND ref_id = $2 AND environment = $3 AND kind = $4',
    [listType, refId, environment, LIST_KIND],
  );
  if (result.rows.length > 0 && result.rows[0].mdblist_list_id) {
    return {
      listId: result.rows[0].mdblist_list_id,
      listUrl: result.rows[0].mdblist_list_url,
    };
  }
  return null;
}

/**
 * Sync TMDB IDs into a persisted list. If MDBList no longer has it (deleted on
 * the website), recreate it and store the new id — or, with nothing to sync,
 * forget the stale row. Returns the list actually synced, or null if skipped.
 */
async function syncOrRecreateMdbList(
  apiKey: string,
  listType: string,
  refId: number,
  name: string,
  environment: string,
  list: { listId: number; listUrl: string },
  tmdbIds: number[],
): Promise<{ listId: number; listUrl: string } | null> {
  try {
    await syncList(apiKey, list.listId, tmdbIds);
    return list;
  } catch (err) {
    if (!(err instanceof MdbListNotFoundError)) throw err;
  }

  console.warn(`MDBList list ${list.listId} ("${name}") not found; recreating`);
  if (tmdbIds.length === 0) {
    await pool.query(
      'DELETE FROM kometa_mdblist_lists WHERE list_type = $1 AND ref_id = $2 AND environment = $3 AND kind = $4',
      [listType, refId, environment, LIST_KIND],
    );
    return null;
  }

  const created = await createAndStoreMdbList(apiKey, listType, refId, name, environment);
  await syncList(apiKey, created.listId, tmdbIds);
  return created;
}

/** Generate Kometa YAML with multiple collections. */
export function generateMultiCollectionYaml(lists: ExportListResult[]): string {
  const today = new Date().toISOString().split('T')[0];
  let yaml = `## MovieNight Collections — auto-exported ${today}\n`;
  yaml += `## Generated by MovieNight. Do not edit manually.\n`;
  yaml += `collections:\n`;
  for (const list of lists) {
    yaml += `  "${list.name}":\n`;
    yaml += `    mdblist_list: ${list.mdblistUrl}\n`;
    yaml += `    collection_order: custom\n`;
    yaml += `    sync_mode: sync\n`;
    yaml += `    minimum_items: 1\n`;
    yaml += `    label: ${MOVIENIGHT_PLEX_LABEL}\n`;
    yaml += `    radarr_add_missing: true\n`;
    yaml += `    radarr_search: true\n`;
    yaml += `    visible_home: true\n`;
    yaml += `    visible_shared: true\n`;
    yaml += `    summary: "MovieNight — ${list.name} — exported ${today}"\n`;
  }
  return yaml;
}

/**
 * Main export function: builds combined + solo lists, syncs to MDBList, writes YAML.
 * Used by both the resolver and the scheduler.
 */
export async function runKometaExport(options: ExportOptions): Promise<ExportResult> {
  const { collectionsPath, mdblistApiKey, namePrefix, environment } = options;
  const lists: ExportListResult[] = [];

  // 1. Combined lists — one per accepted connection
  const connections = await getAcceptedConnections();
  for (const conn of connections) {
    const tmdbIds = await getCombinedTmdbIds(conn.userAId, conn.userBId);
    const name = `${namePrefix}${conn.userAName} & ${conn.userBName}`;
    let listId: number;
    let listUrl: string;
    if (tmdbIds.length === 0) {
      // Only sync (to clear) if a list already exists; otherwise skip to avoid
      // creating an empty list on MDBList.
      const existing = await findExistingMdbList('combined', conn.connectionId, environment);
      if (!existing) continue;
      listId = existing.listId;
      listUrl = existing.listUrl;
    } else {
      const created = await getOrCreateMdbList(
        mdblistApiKey,
        'combined',
        conn.connectionId,
        name,
        environment,
      );
      listId = created.listId;
      listUrl = created.listUrl;
    }
    const synced = await syncOrRecreateMdbList(
      mdblistApiKey,
      'combined',
      conn.connectionId,
      name,
      environment,
      { listId, listUrl },
      tmdbIds,
    );
    if (!synced) continue;
    lists.push({
      name,
      type: 'combined',
      movieCount: tmdbIds.length,
      mdblistUrl: synced.listUrl,
    });
  }

  // 2. Solo lists — one per user who has connections
  const users = await getUsersWithConnections();
  for (const user of users) {
    const tmdbIds = await getSoloTmdbIds(user.id);
    const name = `${namePrefix}Just ${user.name}`;
    let listId: number;
    let listUrl: string;
    if (tmdbIds.length === 0) {
      const existing = await findExistingMdbList('solo', user.id, environment);
      if (!existing) continue;
      listId = existing.listId;
      listUrl = existing.listUrl;
    } else {
      const created = await getOrCreateMdbList(mdblistApiKey, 'solo', user.id, name, environment);
      listId = created.listId;
      listUrl = created.listUrl;
    }
    const synced = await syncOrRecreateMdbList(
      mdblistApiKey,
      'solo',
      user.id,
      name,
      environment,
      { listId, listUrl },
      tmdbIds,
    );
    if (!synced) continue;
    lists.push({ name, type: 'solo', movieCount: tmdbIds.length, mdblistUrl: synced.listUrl });
  }

  // 3. Write YAML (skipped when collectionsPath is null, e.g. dev mode)
  const yamlContent = generateMultiCollectionYaml(lists);
  let filePath: string | null = null;
  if (collectionsPath) {
    filePath = path.join(collectionsPath, 'movienight.yml');
    await fs.promises.writeFile(filePath, yamlContent, 'utf8');
  }

  // 4. Reconcile Plex — delete MovieNight-labeled collections no longer emitted.
  // Fire-and-swallow: the YAML has already been written, so Kometa will still
  // update everything correctly. Missing config / Plex unreachable just means
  // orphan cleanup catches up on the next cycle.
  await reconcilePlexCollections(lists);

  return { filePath, yamlContent, lists };
}

async function reconcilePlexCollections(lists: ExportListResult[]): Promise<void> {
  const plexUrl = process.env.PLEX_URL;
  const plexToken = process.env.PLEX_TOKEN;
  if (!plexUrl || !plexToken) return;

  try {
    const sectionId =
      process.env.PLEX_MOVIES_SECTION_ID || (await resolveMoviesSectionId(plexUrl, plexToken));
    if (!sectionId) {
      console.warn('[Kometa Exporter] Plex reconcile skipped: no movies section found');
      return;
    }

    const currentNames = new Set(lists.map((l) => l.name));
    const plexCollections = await fetchPlexCollectionsByLabel(
      plexUrl,
      plexToken,
      sectionId,
      MOVIENIGHT_PLEX_LABEL,
    );

    for (const c of plexCollections) {
      if (currentNames.has(c.title)) continue;
      try {
        await deletePlexCollection(plexUrl, plexToken, c.ratingKey);
        console.log(
          `[Kometa Exporter] Deleted orphaned Plex collection "${c.title}" (ratingKey ${c.ratingKey})`,
        );
      } catch (err) {
        console.warn(
          `[Kometa Exporter] Failed to delete Plex collection "${c.title}" (ratingKey ${c.ratingKey}):`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  } catch (err) {
    console.warn(
      '[Kometa Exporter] Plex reconcile skipped:',
      err instanceof Error ? err.message : err,
    );
  }
}
