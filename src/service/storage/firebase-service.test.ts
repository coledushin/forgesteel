import { beforeEach, describe, expect, test, vi } from 'vitest';
import { FirebaseService } from '@/service/storage/firebase-service';
import { Hero } from '@/models/hero';

// In-memory stand-in for Firestore, keyed by document path
const fake = vi.hoisted(() => ({
	docs: new Map<string, Record<string, unknown>>(),
	writes: [] as string[]
}));

vi.mock('firebase/app', () => ({
	initializeApp: () => ({})
}));

vi.mock('firebase/auth', () => ({
	GoogleAuthProvider: class {},
	getAuth: () => ({ currentUser: { uid: 'u1' } }),
	onAuthStateChanged: (_auth: unknown, cb: (user: unknown) => void) => cb({ uid: 'u1' }),
	signInWithPopup: vi.fn()
}));

vi.mock('firebase/firestore', () => {
	const snap = (path: string) => ({
		exists: () => fake.docs.has(path),
		data: () => fake.docs.get(path)
	});
	return {
		getFirestore: () => ({}),
		doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
		getDoc: async (ref: { path: string }) => snap(ref.path),
		setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
			fake.writes.push(ref.path);
			fake.docs.set(ref.path, data);
		},
		writeBatch: () => {
			const ops: (() => void)[] = [];
			return {
				set: (ref: { path: string }, data: Record<string, unknown>) => {
					ops.push(() => {
						fake.writes.push(ref.path);
						fake.docs.set(ref.path, data);
					});
				},
				delete: (ref: { path: string }) => {
					ops.push(() => {
						fake.writes.push(`delete:${ref.path}`);
						fake.docs.delete(ref.path);
					});
				},
				commit: async () => ops.forEach(op => op())
			};
		}
	};
});

const hero = (id: string, name = id) => ({ id, name }) as unknown as Hero;

const createService = async () => {
	const service = new FirebaseService();
	await service.initialize();
	return service;
};

beforeEach(() => {
	fake.docs.clear();
	fake.writes.length = 0;
});

describe('FirebaseService', () => {
	describe('non-hero keys', () => {
		test('stores values as JSON strings under users/{uid}/data/{key}', async () => {
			const service = await createService();
			await service.put('forgesteel-session', { a: [ [ 1 ], [ 2 ] ] });

			expect(typeof fake.docs.get('users/u1/data/forgesteel-session')?.value).toBe('string');
			expect(await service.get('forgesteel-session')).toEqual({ a: [ [ 1 ], [ 2 ] ] });
		});

		test('still reads values stored as raw objects', async () => {
			fake.docs.set('users/u1/data/forgesteel-options', { value: { x: 1 } });
			const service = await createService();

			expect(await service.get('forgesteel-options')).toEqual({ x: 1 });
		});
	});

	describe('heroes', () => {
		test('reads the legacy single document when no hero index exists', async () => {
			fake.docs.set('users/u1/data/forgesteel-heroes', { value: JSON.stringify([ hero('a'), hero('b') ]) });
			const service = await createService();

			expect(await service.get<Hero[]>('forgesteel-heroes')).toEqual([ hero('a'), hero('b') ]);
		});

		test('returns null when there are no heroes at all', async () => {
			const service = await createService();

			expect(await service.get<Hero[]>('forgesteel-heroes')).toBeNull();
		});

		test('writes one document per hero plus an index, and leaves the legacy document alone', async () => {
			fake.docs.set('users/u1/data/forgesteel-heroes', { value: JSON.stringify([ hero('old') ]) });
			const service = await createService();

			await service.put('forgesteel-heroes', [ hero('b'), hero('a') ]);

			expect(JSON.parse(fake.docs.get('users/u1/data/forgesteel-hero-a')?.value as string)).toEqual(hero('a'));
			expect(JSON.parse(fake.docs.get('users/u1/data/forgesteel-hero-b')?.value as string)).toEqual(hero('b'));
			expect(fake.docs.get('users/u1/data/forgesteel-heroes-index')?.ids).toEqual([ 'b', 'a' ]);
			expect(fake.docs.has('users/u1/data/forgesteel-heroes')).toBe(true);

			// A fresh service reads the new layout, in the saved order
			const reloaded = await createService();
			expect(await reloaded.get<Hero[]>('forgesteel-heroes')).toEqual([ hero('b'), hero('a') ]);
		});

		test('deletes the documents of removed heroes', async () => {
			const service = await createService();
			await service.put('forgesteel-heroes', [ hero('a'), hero('b') ]);

			await service.put('forgesteel-heroes', [ hero('b') ]);

			expect(fake.docs.has('users/u1/data/forgesteel-hero-a')).toBe(false);
			expect(fake.docs.get('users/u1/data/forgesteel-heroes-index')?.ids).toEqual([ 'b' ]);
		});

		test('keeps an empty hero list empty instead of falling back to the legacy document', async () => {
			fake.docs.set('users/u1/data/forgesteel-heroes', { value: JSON.stringify([ hero('old') ]) });
			const service = await createService();
			await service.put('forgesteel-heroes', [ hero('a') ]);

			await service.put('forgesteel-heroes', []);

			const reloaded = await createService();
			expect(await reloaded.get<Hero[]>('forgesteel-heroes')).toEqual([]);
		});

		test('only rewrites heroes that changed', async () => {
			const service = await createService();
			await service.put('forgesteel-heroes', [ hero('a'), hero('b') ]);
			fake.writes.length = 0;

			await service.put('forgesteel-heroes', [ hero('a'), hero('b', 'renamed') ]);

			expect(fake.writes).toContain('users/u1/data/forgesteel-hero-b');
			expect(fake.writes).not.toContain('users/u1/data/forgesteel-hero-a');
		});

		test('skips unchanged heroes after loading them', async () => {
			const first = await createService();
			await first.put('forgesteel-heroes', [ hero('a'), hero('b') ]);
			fake.writes.length = 0;

			const second = await createService();
			const loaded = await second.get<Hero[]>('forgesteel-heroes');
			await second.put('forgesteel-heroes', loaded!);

			expect(fake.writes.filter(w => w.startsWith('users/u1/data/forgesteel-hero-'))).toEqual([]);
		});

		test('encodes hero ids that are not valid document ids', async () => {
			const service = await createService();
			await service.put('forgesteel-heroes', [ hero('x/y') ]);

			expect(fake.docs.has('users/u1/data/forgesteel-hero-x%2Fy')).toBe(true);
			expect(await (await createService()).get<Hero[]>('forgesteel-heroes')).toEqual([ hero('x/y') ]);
		});
	});
});
