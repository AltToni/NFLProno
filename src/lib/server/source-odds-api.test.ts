import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Le jeu alimente par The Odds API, de bout en bout : snapshot, poll, points.
 *
 * Cas d'origine : en decembre 2026, ESPN repond 403 au VPS et plus aucun score
 * ne descend. La bascule doit aussi reprendre les matchs de la semaine en
 * cours, crees depuis ESPN avec des identifiants ESPN, sans les dupliquer ni
 * perdre les pronostics deja saisis.
 *
 * Aucun reseau : `fetch` repond avec la forme documentee de l'API, et seule
 * l'horloge (`Date`) est figee, pour que les minuteries de `fetch` tournent.
 */

let repertoire: string;
let m: {
	db: typeof import('./db');
	schema: typeof import('./db/schema');
	sync: typeof import('./sync');
	results: typeof import('./results');
	settings: typeof import('./settings');
};

const t = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const figerHorloge = (iso: string) => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(iso));
};

function reponse(corps: unknown) {
	return new Response(JSON.stringify(corps), {
		status: 200,
		headers: { 'x-requests-remaining': '480', 'x-requests-used': '20', 'x-requests-last': '1' }
	});
}

const h2h = (home: string, away: string, mlHome: number, mlAway: number) => [
	{
		key: 'draftkings',
		markets: [{ key: 'h2h', outcomes: [{ name: home, price: mlHome }, { name: away, price: mlAway }] }]
	}
];

beforeAll(async () => {
	repertoire = mkdtempSync(join(tmpdir(), 'nflprono-source-'));
	process.env.DATABASE_PATH = join(repertoire, 'test.db');
	process.env.CRON_ENABLED = '0';
	process.env.ODDS_API_KEY = 'cle-de-test';
	process.env.SEASON_YEAR = '2026';
	m = {
		db: await import('./db'),
		schema: await import('./db/schema'),
		sync: await import('./sync'),
		results: await import('./results'),
		settings: await import('./settings')
	};
	m.settings.seedSettings();
});

afterAll(() => {
	vi.useRealTimers();
	m?.db?.sqlite?.close();
	rmSync(repertoire, { recursive: true, force: true });
	delete process.env.ODDS_API_KEY;
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('snapshot depuis The Odds API', () => {
	it('fige la semaine du prochain coup d\'envoi, avec ses cotes', async () => {
		// Mercredi 9 decembre, 09:00 : le prochain match est le jeudi soir.
		figerHorloge('2026-12-09T09:00:00Z');
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			reponse([
				{
					id: 'oa-tnf',
					commence_time: t('2026-12-11T01:15:00Z'), // jeudi soir : semaine 14
					home_team: 'Kansas City Chiefs',
					away_team: 'Las Vegas Raiders',
					bookmakers: h2h('Kansas City Chiefs', 'Las Vegas Raiders', -400, 320)
				},
				{
					id: 'oa-dim',
					commence_time: t('2026-12-13T18:00:00Z'), // dimanche : semaine 14
					home_team: 'Detroit Lions',
					away_team: 'Green Bay Packers',
					bookmakers: h2h('Detroit Lions', 'Green Bay Packers', -150, 130)
				},
				{
					id: 'oa-s15',
					commence_time: t('2026-12-20T18:00:00Z'), // semaine 15 : a laisser de cote
					home_team: 'Buffalo Bills',
					away_team: 'Miami Dolphins',
					bookmakers: h2h('Buffalo Bills', 'Miami Dolphins', -200, 170)
				}
			])
		);

		const resultat = await m.sync.runSnapshot();

		expect(resultat).toMatchObject({ seasontype: 2, week: 14, weekLabel: 'Semaine 14' });
		expect(resultat.gamesUpserted).toBe(2);
		expect(resultat.snapshotsCreated).toBe(2);
		// Des cotes reelles : aucun repli 50/50.
		expect(resultat.fallbacks).toEqual([]);

		const { db } = m.db;
		const { oddsSnapshots } = m.schema;
		const bareme = db.select().from(oddsSnapshots).where(eq(oddsSnapshots.gameId, 'oa-tnf')).get()!;
		expect(bareme).toMatchObject({ moneylineHome: -400, moneylineAway: 320, fallback: 0 });
		expect(bareme.basePointsAway).toBeGreaterThan(bareme.basePointsHome); // l'outsider rapporte plus
	});
});

describe('poll depuis The Odds API', () => {
	let semaine13: number;
	const MATCH_ESPN = '401772950'; // cree par un snapshot ESPN, avant la bascule

	beforeAll(() => {
		const { db } = m.db;
		const { weeks, games, oddsSnapshots, picks, users } = m.schema;
		const joueur = db
			.insert(users)
			.values({ pseudo: 'Toni', email: 'toni@example.invalid', createdAt: 0 })
			.returning({ id: users.id })
			.get().id;
		semaine13 = db
			.insert(weeks)
			.values({ season: 2026, seasontype: 2, number: 13, label: 'Semaine 13', status: 'ouverte' })
			.returning({ id: weeks.id })
			.get().id;
		db.insert(games)
			.values({
				id: MATCH_ESPN,
				weekId: semaine13,
				homeAbbr: 'ATL',
				homeName: 'Atlanta Falcons',
				awayAbbr: 'DET',
				awayName: 'Detroit Lions',
				kickoffUtc: t('2026-12-06T18:00:00Z'),
				status: 'scheduled',
				updatedAt: 1
			})
			.run();
		db.insert(oddsSnapshots)
			.values({
				gameId: MATCH_ESPN,
				pHome: 0.4,
				pAway: 0.6,
				basePointsHome: 63,
				basePointsAway: 42,
				capturedAt: 1
			})
			.run();
		db.insert(picks)
			.values({ userId: joueur, gameId: MATCH_ESPN, pickSide: 'away', marginPred: 7, createdAt: 1, updatedAt: 1 })
			.run();
	});

	it('n\'appelle pas le fournisseur quand aucun match n\'est en jeu', async () => {
		figerHorloge('2026-12-06T12:00:00Z'); // dimanche matin, avant tout coup d'envoi
		const espion = vi.spyOn(globalThis, 'fetch');

		const rapport = await m.sync.syncScores();

		expect(espion).not.toHaveBeenCalled();
		expect(rapport.note).toMatch(/aucun match en jeu/);
		expect(rapport.echecs).toEqual([]);
	});

	it('met a jour le match ESPN de la semaine en cours, sans le dupliquer', async () => {
		figerHorloge('2026-12-06T21:30:00Z'); // match commence
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			reponse([
				{
					id: 'oa-atl-det', // identifiant du fournisseur, pas celui d'ESPN
					commence_time: t('2026-12-06T18:00:00Z'),
					completed: true,
					home_team: 'Atlanta Falcons',
					away_team: 'Detroit Lions',
					scores: [
						{ name: 'Atlanta Falcons', score: '20' },
						{ name: 'Detroit Lions', score: '27' }
					]
				}
			])
		);

		const rapport = await m.sync.syncScores();
		expect(rapport).toMatchObject({ games: 1, finals: 1, echecs: [], note: null });

		const { db } = m.db;
		const { games, scores } = m.schema;
		const ligne = db.select().from(games).where(eq(games.id, MATCH_ESPN)).get()!;
		expect(ligne).toMatchObject({ status: 'final', scoreHome: 20, scoreAway: 27 });
		// Pas de double : la ligne ESPN a ete mise a jour, rien n'a ete cree.
		expect(db.select().from(games).where(eq(games.weekId, semaine13)).all()).toHaveLength(1);

		// Et le pronostic deja saisi est bien compte : DET +7, pile.
		m.results.computePendingScores();
		const points = db.select().from(scores).where(eq(scores.gameId, MATCH_ESPN)).get()!;
		expect(points).toMatchObject({ correct: 1, exactMargin: 1 });
	});

	it('respecte l\'intervalle entre deux releves, pour menager le quota', async () => {
		const { db } = m.db;
		const { games } = m.schema;
		// Un autre match commence : il y a de nouveau quelque chose en jeu.
		db.insert(games)
			.values({
				id: 'oa-autre',
				weekId: semaine13,
				homeAbbr: 'PHI',
				homeName: 'Philadelphia Eagles',
				awayAbbr: 'DAL',
				awayName: 'Dallas Cowboys',
				kickoffUtc: t('2026-12-06T21:25:00Z'),
				status: 'scheduled',
				updatedAt: 1
			})
			.run();

		// Le releve precedent date de 21:30 ; a 21:45, l'intervalle de 30 min court.
		figerHorloge('2026-12-06T21:45:00Z');
		const espion = vi.spyOn(globalThis, 'fetch');

		const rapport = await m.sync.syncScores();

		expect(espion).not.toHaveBeenCalled();
		expect(rapport.note).toMatch(/prochain releve des scores dans 15 min/);
		expect(db.select().from(games).where(and(eq(games.id, 'oa-autre'))).get()?.status).toBe(
			'scheduled'
		);
	});
});
