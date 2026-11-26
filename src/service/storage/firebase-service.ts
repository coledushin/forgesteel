import { GoogleAuthProvider, User, getAuth, onAuthStateChanged, signInWithPopup } from 'firebase/auth';
import { WriteBatch, doc, getDoc, getFirestore, setDoc, writeBatch } from 'firebase/firestore';
import { Hero } from '@/models/hero';
import { StorageService } from '@/service/storage/storage-service';
import { initializeApp } from 'firebase/app';

const firebaseConfig = {
	apiKey: 'AIzaSyD7X36A-L49OoyQ4vlgHXIL3v4o0in3aNw',
	authDomain: 'forgesteel-db477.firebaseapp.com',
	projectId: 'forgesteel-db477',
	storageBucket: 'forgesteel-db477.firebasestorage.app',
	messagingSenderId: '891967573630',
	appId: '1:891967573630:web:754d48a475f57dc074122f'
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const provider = new GoogleAuthProvider();

const HEROES_KEY = 'forgesteel-heroes';
const HEROES_INDEX_KEY = 'forgesteel-heroes-index';
const HERO_KEY_PREFIX = 'forgesteel-hero-';
// Firestore allows 500 writes per batch
const MAX_BATCH_WRITES = 400;

let signInPromiseResolve: (() => void) | null = null;

export class FirebaseService implements StorageService {
	private user: User | null = null;
	private authReady: Promise<void>;
	// JSON of each hero as last read from or written to Firestore, so unchanged heroes aren't rewritten
	private storedHeroJson = new Map<string, string>();

	constructor() {
		this.authReady = new Promise<void>(resolve => {
			onAuthStateChanged(auth, user => {
				this.user = user;
				resolve();
			});
		});
	}

	async initialize(): Promise<boolean> {
		await this.authReady;
		if (this.user) return true;

		// User not signed in — wait for them to click the sign-in button
		// The DataLoader UI will show the button, which calls FirebaseService.signIn()
		return new Promise<boolean>(resolve => {
			signInPromiseResolve = () => resolve(true);
			// If sign-in doesn't happen within 1ms, return false to let the loader show UI
			setTimeout(() => {
				if (!this.user) {
					resolve(false);
				}
			}, 1);
		});
	}

	static async signIn(): Promise<boolean> {
		try {
			const result = await signInWithPopup(auth, provider);
			if (result.user && signInPromiseResolve) {
				signInPromiseResolve();
				signInPromiseResolve = null;
			}
			return true;
		} catch (error) {
			console.error('Firebase sign-in failed:', error);
			return false;
		}
	}

	async get<T>(key: string): Promise<T | null> {
		if (!this.user) return null;

		// Heroes are read without catching errors: returning null would make the app
		// treat a failed read as "no heroes", and the next save would delete them
		if (key === HEROES_KEY) {
			return await this.getHeroes() as T | null;
		}

		try {
			return await this.readValue<T>(key);
		} catch (error) {
			console.error('Firebase get failed:', error);
			return null;
		}
	}

	async put<T>(key: string, value: T): Promise<T> {
		if (!this.user) throw new Error('Not authenticated');

		try {
			if (key === HEROES_KEY) {
				await this.putHeroes(value as Hero[]);
			} else {
				await setDoc(this.dataDoc(key), { value: JSON.stringify(value), updatedAt: new Date().toISOString() });
			}
			return value;
		} catch (error) {
			console.error('Firebase put failed:', error);
			throw error;
		}
	}

	// #region Storage layout

	// Values live at users/{uid}/data/{key}, stored as JSON strings because Firestore
	// rejects undefined fields and nested arrays. Heroes are too big to share one
	// document (Firestore caps documents at 1 MiB), so each hero has its own document
	// at data/forgesteel-hero-{id}, and data/forgesteel-heroes-index lists the ids in order.
	// Until that index exists, heroes are read from the old single data/forgesteel-heroes
	// document, which is kept as a backup after the first save.

	private dataDoc(key: string) {
		return doc(db, 'users', this.user!.uid, 'data', key);
	}

	private heroDoc(id: string) {
		// Kept in the data collection, which the security rules already allow;
		// encoded so ids containing '/' or other reserved characters are valid document ids
		return this.dataDoc(`${HERO_KEY_PREFIX}${encodeURIComponent(id)}`);
	}

	private async readValue<T>(key: string): Promise<T | null> {
		const snap = await getDoc(this.dataDoc(key));
		if (!snap.exists()) return null;

		// Older documents may hold the raw object instead of a JSON string
		const value = snap.data().value;
		return (typeof value === 'string' ? JSON.parse(value) : value) as T;
	}

	private async getHeroes(): Promise<Hero[] | null> {
		const index = await getDoc(this.dataDoc(HEROES_INDEX_KEY));
		if (!index.exists()) {
			return this.readValue<Hero[]>(HEROES_KEY);
		}

		const ids = index.data().ids as string[];
		const snaps = await Promise.all(ids.map(id => getDoc(this.heroDoc(id))));

		this.storedHeroJson.clear();
		const heroes: Hero[] = [];
		snaps.forEach((snap, n) => {
			if (snap.exists()) {
				const json = snap.data().value as string;
				this.storedHeroJson.set(ids[n], json);
				heroes.push(JSON.parse(json));
			}
		});
		return heroes;
	}

	private async putHeroes(heroes: Hero[]) {
		const ids = heroes.map(h => h.id);
		if (new Set(ids).size !== ids.length) {
			throw new Error('Cannot save heroes: two heroes share the same id');
		}

		const index = await getDoc(this.dataDoc(HEROES_INDEX_KEY));
		const previousIds = index.exists() ? index.data().ids as string[] : [];
		const removedIds = previousIds.filter(id => !ids.includes(id));
		const updatedAt = new Date().toISOString();

		const changed = heroes
			.map(hero => ({ id: hero.id, json: JSON.stringify(hero) }))
			.filter(h => this.storedHeroJson.get(h.id) !== h.json);

		// The index is written last, so it never lists a hero whose document doesn't exist yet
		const ops: ((batch: WriteBatch) => void)[] = [
			...changed.map(h => (batch: WriteBatch) => batch.set(this.heroDoc(h.id), { value: h.json, updatedAt })),
			...removedIds.map(id => (batch: WriteBatch) => batch.delete(this.heroDoc(id))),
			batch => batch.set(this.dataDoc(HEROES_INDEX_KEY), { ids, updatedAt })
		];

		for (let n = 0; n < ops.length; n += MAX_BATCH_WRITES) {
			const batch = writeBatch(db);
			ops.slice(n, n + MAX_BATCH_WRITES).forEach(op => op(batch));
			await batch.commit();
		}

		changed.forEach(h => this.storedHeroJson.set(h.id, h.json));
		removedIds.forEach(id => this.storedHeroJson.delete(id));
	}

	// #endregion

	static getAuth() {
		return auth;
	}

	static isSignedIn(): boolean {
		return auth.currentUser !== null;
	}

	getUser(): User | null {
		return this.user;
	}

	async signOut(): Promise<void> {
		await auth.signOut();
		this.user = null;
	}
}
