const mockQuery = jest.fn();
jest.mock('../db', () => ({
  __esModule: true,
  default: { query: mockQuery },
}));

const mockCreateList = jest.fn();
const mockSyncList = jest.fn();
jest.mock('../mdblist', () => ({
  createList: (...args: any[]) => mockCreateList(...args),
  syncList: (...args: any[]) => mockSyncList(...args),
  MdbListNotFoundError: jest.requireActual('../mdblist').MdbListNotFoundError,
}));

const mockWriteFile = jest.fn();
jest.mock('fs', () => ({
  promises: { writeFile: mockWriteFile },
}));

const mockFetchPlexCollectionsByLabel = jest.fn();
const mockDeletePlexCollection = jest.fn();
const mockResolveMoviesSectionId = jest.fn();
jest.mock('../plexClient', () => ({
  fetchPlexCollectionsByLabel: (...args: any[]) => mockFetchPlexCollectionsByLabel(...args),
  deletePlexCollection: (...args: any[]) => mockDeletePlexCollection(...args),
  resolveMoviesSectionId: (...args: any[]) => mockResolveMoviesSectionId(...args),
}));

import {
  runKometaExport,
  generateMultiCollectionYaml,
  ExportListResult,
  ExportOptions,
} from '../kometaExport';
import { MdbListNotFoundError } from '../mdblist';

const defaultOptions: ExportOptions = {
  collectionsPath: '/tmp/kometa',
  mdblistApiKey: 'test-key',
  namePrefix: '',
  environment: 'production',
};

beforeEach(() => {
  jest.clearAllMocks();
  mockWriteFile.mockResolvedValue(undefined);
  // Default: Plex not configured — reconciler is a no-op.
  delete process.env.PLEX_URL;
  delete process.env.PLEX_TOKEN;
  delete process.env.PLEX_MOVIES_SECTION_ID;
});

describe('generateMultiCollectionYaml', () => {
  it('generates YAML with quoted collection names for & safety', () => {
    const lists: ExportListResult[] = [
      {
        name: 'Alice & Bob',
        type: 'combined',
        movieCount: 3,
        mdblistUrl: 'https://mdblist.com/lists/u/alice-bob',
      },
      {
        name: 'Just Charlie',
        type: 'solo',
        movieCount: 1,
        mdblistUrl: 'https://mdblist.com/lists/u/just-charlie',
      },
    ];
    const yaml = generateMultiCollectionYaml(lists);
    expect(yaml).toContain('"Alice & Bob":');
    expect(yaml).toContain('"Just Charlie":');
    expect(yaml).toContain('mdblist_list: https://mdblist.com/lists/u/alice-bob');
    expect(yaml).toContain('collection_order: custom');
    expect(yaml).toContain('sync_mode: sync');
    // Kometa's global minimum (2) would otherwise drop single-movie lists
    expect(yaml).toContain('minimum_items: 1');
    expect(yaml).toContain('label: MovieNight');
    expect(yaml).toContain('radarr_add_missing: true');
  });

  it('generates empty collections section when no lists', () => {
    const yaml = generateMultiCollectionYaml([]);
    expect(yaml).toContain('collections:\n');
    // No collection entries
    expect(yaml).not.toContain('mdblist_list:');
  });
});

describe('runKometaExport', () => {
  it('exports combined list for an accepted connection', async () => {
    // getAcceptedConnections query
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds query (for connection 10)
    mockQuery.mockResolvedValueOnce({
      rows: [{ tmdb_id: 100 }, { tmdb_id: 200 }],
    });
    // getOrCreateMdbList: SELECT existing
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // createList
    mockCreateList.mockResolvedValueOnce({
      id: 42,
      slug: 'alice-bob',
      url: 'https://mdblist.com/lists/u/alice-bob',
    });
    // INSERT kometa_mdblist_lists
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // syncList
    mockSyncList.mockResolvedValueOnce(undefined);

    // getUsersWithConnections query
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 1, display_name: 'Alice', username: 'alice' },
        { id: 2, display_name: 'Bob', username: 'bob' },
      ],
    });
    // getSoloTmdbIds for user 1 (empty = no solo movies)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // findExistingMdbList for user 1 solo (no pre-existing list → skip)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // getSoloTmdbIds for user 2 (empty)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // findExistingMdbList for user 2 solo (no pre-existing list → skip)
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport(defaultOptions);

    expect(result.lists).toHaveLength(1);
    expect(result.lists[0].name).toBe('Alice & Bob');
    expect(result.lists[0].type).toBe('combined');
    expect(result.lists[0].movieCount).toBe(2);
    expect(mockSyncList).toHaveBeenCalledWith('test-key', 42, [100, 200]);
    expect(mockWriteFile).toHaveBeenCalledWith(
      '/tmp/kometa/movienight.yml',
      expect.stringContaining('"Alice & Bob":'),
      'utf8',
    );
    expect(result.filePath).toBe('/tmp/kometa/movienight.yml');
    expect(result.yamlContent).toContain('"Alice & Bob":');
  });

  it('exports solo list when all connections passed', async () => {
    // getAcceptedConnections (empty — no combined lists)
    mockQuery.mockResolvedValueOnce({ rows: [] });

    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 1, display_name: 'Alice', username: 'alice' }],
    });
    // getSoloTmdbIds for user 1
    mockQuery.mockResolvedValueOnce({
      rows: [{ tmdb_id: 300 }],
    });
    // getOrCreateMdbList: SELECT existing
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // createList
    mockCreateList.mockResolvedValueOnce({
      id: 55,
      slug: 'just-alice',
      url: 'https://mdblist.com/lists/u/just-alice',
    });
    // INSERT
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // syncList
    mockSyncList.mockResolvedValueOnce(undefined);

    const result = await runKometaExport(defaultOptions);

    expect(result.lists).toHaveLength(1);
    expect(result.lists[0].name).toBe('Just Alice');
    expect(result.lists[0].type).toBe('solo');
    expect(result.lists[0].movieCount).toBe(1);
    expect(mockSyncList).toHaveBeenCalledWith('test-key', 55, [300]);
  });

  it('reuses existing MDBList list on subsequent exports', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({
      rows: [{ tmdb_id: 100 }],
    });
    // getOrCreateMdbList: SELECT existing — list already exists
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/alice-bob' }],
    });
    // syncList
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await runKometaExport(defaultOptions);

    expect(mockCreateList).not.toHaveBeenCalled();
    expect(mockSyncList).toHaveBeenCalledWith('test-key', 42, [100]);
  });

  it('skips empty combined lists (no TMDB-matched movies, no existing list)', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds — empty
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // findExistingMdbList — no pre-existing list
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport(defaultOptions);

    expect(result.lists).toHaveLength(0);
    expect(mockCreateList).not.toHaveBeenCalled();
    expect(mockSyncList).not.toHaveBeenCalled();
  });

  it('clears a pre-existing list when all its movies are now watched/removed', async () => {
    // getAcceptedConnections — one pair
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds — empty (all movies watched)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // findExistingMdbList — list does exist
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/ab' }],
    });
    // getUsersWithConnections (empty)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // syncList is called with empty tmdbIds (clears the list)
    mockSyncList.mockResolvedValueOnce(undefined);

    const result = await runKometaExport(defaultOptions);

    expect(mockCreateList).not.toHaveBeenCalled();
    expect(mockSyncList).toHaveBeenCalledWith('test-key', 42, []);
    expect(result.lists).toHaveLength(1);
    expect(result.lists[0]).toEqual(
      expect.objectContaining({ name: 'Alice & Bob', type: 'combined', movieCount: 0 }),
    );
  });

  it('recreates the list when MDBList reports the stored list as not found', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 100 }] });
    // getOrCreateMdbList: SELECT existing — stale id
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/old' }],
    });
    // syncList on stale list — not found
    mockSyncList.mockRejectedValueOnce(
      new MdbListNotFoundError(42, 'MDBList get items failed (404): List not found'),
    );
    // createList
    mockCreateList.mockResolvedValueOnce({
      id: 77,
      slug: 'alice-bob',
      url: 'https://mdblist.com/lists/u/new',
    });
    // upsert new id
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // syncList on new list
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport(defaultOptions);

    expect(mockCreateList).toHaveBeenCalledWith('test-key', 'Alice & Bob');
    expect(mockSyncList).toHaveBeenLastCalledWith('test-key', 77, [100]);
    expect(mockQuery.mock.calls[3][0]).toContain('INSERT INTO kometa_mdblist_lists');
    expect(mockQuery.mock.calls[3][1]).toEqual([
      'combined',
      10,
      'Alice & Bob',
      77,
      'https://mdblist.com/lists/u/new',
      'production',
      'movie',
    ]);
    expect(result.lists[0].mdblistUrl).toBe('https://mdblist.com/lists/u/new');
  });

  it('forgets a missing list instead of recreating it when there is nothing to sync', async () => {
    // getAcceptedConnections — none
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 1, display_name: 'Alice', username: 'alice' }],
    });
    // getSoloTmdbIds — empty
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // findExistingMdbList — stale row
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/old' }],
    });
    mockSyncList.mockRejectedValueOnce(new MdbListNotFoundError(42, 'List not found'));
    // DELETE stale row
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport(defaultOptions);

    expect(mockCreateList).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls[4][0]).toContain('DELETE FROM kometa_mdblist_lists');
    expect(mockQuery.mock.calls[4][1]).toEqual(['solo', 1, 'production', 'movie']);
    expect(result.lists).toHaveLength(0);
  });

  it('propagates non-not-found MDBList errors without recreating', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 100 }] });
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/old' }],
    });
    mockSyncList.mockRejectedValueOnce(new Error('MDBList get items failed (500): boom'));

    await expect(runKometaExport(defaultOptions)).rejects.toThrow('boom');
    expect(mockCreateList).not.toHaveBeenCalled();
  });

  it('sorts pair names alphabetically for consistent naming', async () => {
    // getAcceptedConnections — Bob is requester, Alice is addressee
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 2,
          u1_display: 'Zara',
          u1_username: 'zara',
          u2_id: 1,
          u2_display: 'Alice',
          u2_username: 'alice',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({
      rows: [{ tmdb_id: 100 }],
    });
    // getOrCreateMdbList
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockCreateList.mockResolvedValueOnce({
      id: 1,
      slug: 's',
      url: 'https://mdblist.com/lists/u/s',
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport(defaultOptions);

    // Alice should come first alphabetically
    expect(result.lists[0].name).toBe('Alice & Zara');
  });

  it('falls back to username when display_name is null', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: null,
          u1_username: 'alice',
          u2_id: 2,
          u2_display: null,
          u2_username: 'bob',
        },
      ],
    });
    mockQuery.mockResolvedValueOnce({
      rows: [{ tmdb_id: 100 }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockCreateList.mockResolvedValueOnce({
      id: 1,
      slug: 's',
      url: 'https://mdblist.com/lists/u/s',
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockSyncList.mockResolvedValueOnce(undefined);
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport(defaultOptions);

    expect(result.lists[0].name).toBe('alice & bob');
  });

  it('exports both combined and solo lists in one run', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({
      rows: [{ tmdb_id: 100 }, { tmdb_id: 200 }],
    });
    // getOrCreateMdbList for combined
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/combined' }],
    });
    mockSyncList.mockResolvedValueOnce(undefined);

    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: 1, display_name: 'Alice', username: 'alice' },
        { id: 2, display_name: 'Bob', username: 'bob' },
      ],
    });
    // getSoloTmdbIds for user 1
    mockQuery.mockResolvedValueOnce({
      rows: [{ tmdb_id: 500 }],
    });
    // getOrCreateMdbList for solo Alice
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 55, mdblist_list_url: 'https://mdblist.com/lists/u/solo-alice' }],
    });
    mockSyncList.mockResolvedValueOnce(undefined);
    // getSoloTmdbIds for user 2 (empty)
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // findExistingMdbList for user 2 solo (none → skip)
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport(defaultOptions);

    expect(result.lists).toHaveLength(2);
    expect(result.lists[0]).toEqual(
      expect.objectContaining({ name: 'Alice & Bob', type: 'combined', movieCount: 2 }),
    );
    expect(result.lists[1]).toEqual(
      expect.objectContaining({ name: 'Just Alice', type: 'solo', movieCount: 1 }),
    );

    // YAML should contain both collections
    const writtenYaml = mockWriteFile.mock.calls[0][1];
    expect(writtenYaml).toContain('"Alice & Bob":');
    expect(writtenYaml).toContain('"Just Alice":');
  });

  it('prepends namePrefix to list names in dev mode', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 100 }] });
    // getOrCreateMdbList
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockCreateList.mockResolvedValueOnce({
      id: 1,
      slug: 's',
      url: 'https://mdblist.com/lists/u/s',
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 1, display_name: 'Alice', username: 'alice' }],
    });
    // getSoloTmdbIds for user 1
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 500 }] });
    // getOrCreateMdbList for solo
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockCreateList.mockResolvedValueOnce({
      id: 2,
      slug: 's2',
      url: 'https://mdblist.com/lists/u/s2',
    });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockSyncList.mockResolvedValueOnce(undefined);

    const result = await runKometaExport({
      ...defaultOptions,
      collectionsPath: null,
      namePrefix: '[DEV] ',
      environment: 'development',
    });

    expect(result.lists[0].name).toBe('[DEV] Alice & Bob');
    expect(result.lists[1].name).toBe('[DEV] Just Alice');
    expect(mockCreateList).toHaveBeenCalledWith('test-key', '[DEV] Alice & Bob');
    expect(mockCreateList).toHaveBeenCalledWith('test-key', '[DEV] Just Alice');
  });

  it('skips file write when collectionsPath is null', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 100 }] });
    // getOrCreateMdbList
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/ab' }],
    });
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await runKometaExport({
      ...defaultOptions,
      collectionsPath: null,
    });

    expect(result.filePath).toBeNull();
    expect(result.yamlContent).toContain('"Alice & Bob":');
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('passes environment to DB queries for isolation', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 100 }] });
    // getOrCreateMdbList: SELECT with environment
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockCreateList.mockResolvedValueOnce({
      id: 99,
      slug: 's',
      url: 'https://mdblist.com/lists/u/s',
    });
    // INSERT with environment
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await runKometaExport({
      ...defaultOptions,
      collectionsPath: null,
      namePrefix: '[DEV] ',
      environment: 'development',
    });

    // getOrCreateMdbList SELECT should include environment
    const selectCall = mockQuery.mock.calls.find(
      (call: any[]) =>
        typeof call[0] === 'string' && call[0].includes('kometa_mdblist_lists') && call[1],
    );
    expect(selectCall).toBeDefined();
    expect(selectCall![1]).toContain('development');

    // INSERT should include environment
    const insertCall = mockQuery.mock.calls.find(
      (call: any[]) => typeof call[0] === 'string' && call[0].includes('INSERT INTO'),
    );
    expect(insertCall).toBeDefined();
    expect(insertCall![1]).toContain('development');
  });

  it('scopes list lookups and upserts to kind=movie', async () => {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 100 }] });
    // getOrCreateMdbList: SELECT existing
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockCreateList.mockResolvedValueOnce({
      id: 99,
      slug: 's',
      url: 'https://mdblist.com/lists/u/s',
    });
    // INSERT
    mockQuery.mockResolvedValueOnce({ rows: [] });
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await runKometaExport({ ...defaultOptions, collectionsPath: null });

    const selectCall = mockQuery.mock.calls.find(
      (call: any[]) =>
        typeof call[0] === 'string' &&
        call[0].startsWith('SELECT') &&
        call[0].includes('kometa_mdblist_lists'),
    );
    expect(selectCall![0]).toContain('kind = $4');
    expect(selectCall![1]).toEqual(['combined', 10, 'production', 'movie']);

    // Conflict target must match the (list_type, ref_id, environment, kind)
    // unique constraint, or Postgres rejects the upsert.
    const insertCall = mockQuery.mock.calls.find(
      (call: any[]) => typeof call[0] === 'string' && call[0].includes('INSERT INTO'),
    );
    expect(insertCall![0]).toContain('ON CONFLICT (list_type, ref_id, environment, kind)');
    expect(insertCall![1][6]).toBe('movie');
  });
});

describe('runKometaExport Plex reconciler', () => {
  function mockOneCombinedExport() {
    // getAcceptedConnections
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          connection_id: 10,
          u1_id: 1,
          u1_display: 'Alice',
          u1_username: 'alice',
          u2_id: 2,
          u2_display: 'Bob',
          u2_username: 'bob',
        },
      ],
    });
    // getCombinedTmdbIds
    mockQuery.mockResolvedValueOnce({ rows: [{ tmdb_id: 100 }] });
    // getOrCreateMdbList — reuse existing
    mockQuery.mockResolvedValueOnce({
      rows: [{ mdblist_list_id: 42, mdblist_list_url: 'https://mdblist.com/lists/u/ab' }],
    });
    mockSyncList.mockResolvedValueOnce(undefined);
    // getUsersWithConnections (empty)
    mockQuery.mockResolvedValueOnce({ rows: [] });
  }

  it('is a no-op when PLEX_URL / PLEX_TOKEN are unset', async () => {
    mockOneCombinedExport();
    await runKometaExport(defaultOptions);
    expect(mockFetchPlexCollectionsByLabel).not.toHaveBeenCalled();
    expect(mockDeletePlexCollection).not.toHaveBeenCalled();
  });

  it('deletes Plex collections not in the current export', async () => {
    process.env.PLEX_URL = 'http://plex:32400';
    process.env.PLEX_TOKEN = 'plex-token';
    process.env.PLEX_MOVIES_SECTION_ID = '1';

    mockOneCombinedExport();
    mockFetchPlexCollectionsByLabel.mockResolvedValueOnce([
      { ratingKey: '999', title: 'Alice & Bob' }, // in current export
      { ratingKey: '888', title: 'MovieNight Watchlist' }, // orphan
      { ratingKey: '777', title: 'Just Charlie' }, // orphan
    ]);
    mockDeletePlexCollection.mockResolvedValue(undefined);

    await runKometaExport(defaultOptions);

    expect(mockFetchPlexCollectionsByLabel).toHaveBeenCalledWith(
      'http://plex:32400',
      'plex-token',
      '1',
      'MovieNight',
    );
    expect(mockDeletePlexCollection).toHaveBeenCalledTimes(2);
    expect(mockDeletePlexCollection).toHaveBeenCalledWith('http://plex:32400', 'plex-token', '888');
    expect(mockDeletePlexCollection).toHaveBeenCalledWith('http://plex:32400', 'plex-token', '777');
  });

  it('auto-resolves movies section ID when not provided', async () => {
    process.env.PLEX_URL = 'http://plex:32400';
    process.env.PLEX_TOKEN = 'plex-token';

    mockOneCombinedExport();
    mockResolveMoviesSectionId.mockResolvedValueOnce('3');
    mockFetchPlexCollectionsByLabel.mockResolvedValueOnce([]);

    await runKometaExport(defaultOptions);

    expect(mockResolveMoviesSectionId).toHaveBeenCalledWith('http://plex:32400', 'plex-token');
    expect(mockFetchPlexCollectionsByLabel).toHaveBeenCalledWith(
      'http://plex:32400',
      'plex-token',
      '3',
      'MovieNight',
    );
  });

  it('swallows Plex fetch errors and still returns the export result', async () => {
    process.env.PLEX_URL = 'http://plex:32400';
    process.env.PLEX_TOKEN = 'plex-token';
    process.env.PLEX_MOVIES_SECTION_ID = '1';

    mockOneCombinedExport();
    mockFetchPlexCollectionsByLabel.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

    const result = await runKometaExport(defaultOptions);

    expect(result.lists).toHaveLength(1);
    expect(mockDeletePlexCollection).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Plex reconcile skipped'),
      expect.anything(),
    );
    warnSpy.mockRestore();
  });

  it('swallows individual delete failures and continues with the rest', async () => {
    process.env.PLEX_URL = 'http://plex:32400';
    process.env.PLEX_TOKEN = 'plex-token';
    process.env.PLEX_MOVIES_SECTION_ID = '1';

    mockOneCombinedExport();
    mockFetchPlexCollectionsByLabel.mockResolvedValueOnce([
      { ratingKey: '888', title: 'Orphan One' },
      { ratingKey: '777', title: 'Orphan Two' },
    ]);
    mockDeletePlexCollection
      .mockRejectedValueOnce(new Error('Plex 500'))
      .mockResolvedValueOnce(undefined);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation();

    await runKometaExport(defaultOptions);

    expect(mockDeletePlexCollection).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to delete Plex collection "Orphan One"'),
      expect.anything(),
    );
    warnSpy.mockRestore();
  });
});
