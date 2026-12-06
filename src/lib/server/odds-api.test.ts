import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Client The Odds API, sans reseau : `fetch` est remplace par des reponses de
 * la forme documentee (v4). La base est jetable — le module l'ouvre a l'import,
 * d'ou les imports dynamiques apres l'affectation de DATABASE_PATH.
 */

let repertoire: string;
let api: typeof import('./odds-api');
let m: { db: typeof import('./db'); schema: typeof import('./db/schema') };

const MAINTENANT = Math.floor(Date.now() / 1000);

beforeAll(async () => {
	repertoire = mkdtempSync(join(tmpdir(), 'nflprono-oddsapi-'));
	process.env.DATABASE_PATH = join(repertoire, 'test.db');
	process.env.CRON_ENABLED = '0';
	process.env.ODDS_API_KEY = 'cle-secrete-de-test';
	m = { db: await import('./db'), schema: await import('./db/schema') };
	api = await import('./odds-api');
});

afterAll(() => {
	m?.db?.sqlite?.close();
	rmSync(repertoire, { recursive: true, force: true });
	delete process.env.ODDS_API_KEY;
});

afterEach(() => vi.restoreAllMocks());

/** Une reponse HTTP avec les en-tetes de quota de l'API. */
function reponse(corps: unknown, statut = 200, restants = '412') {
	return new Response(JSON.stringify(corps), {
		status: statut,
		headers: {
			'content-type': 'application/json',
			'x-requests-remaining': restants,
			'x-requests-used': '88',
			'x-requests-last': '2'
		}
	});
}

const EVENEMENT_COTES = {
	id: 'e912',
	sport_key: 'americanfootball_nfl',
	commence_time: MAINTENANT + 86400,
	home_team: 'Kansas City Chiefs',
	away_team: 'Las Vegas Raiders',
	bookmakers: [
		{
			key: 'bovada',
			markets: [{ key: 'h2h', outcomes: [{ name: 'Kansas City Chiefs', price: -450 }, { name: 'Las Vegas Raiders', price: 350 }] }]
		},
		{
			key: 'fanduel',
			markets: [{ key: 'h2h', outcomes: [{ name: 'Kansas City Chiefs', price: -400 }, { name: 'Las Vegas Raiders', price: 320 }] }]
		}
	]
};

describe('equipes', () => {
	it('retrouve abreviation et logo depuis le nom complet', () => {
		expect(api.equipe('Kansas City Chiefs')).toMatchObject({ abbreviation: 'KC' });
		expect(api.equipe('washington commanders')).toMatchObject({ abbreviation: 'WSH' });
		expect(api.equipe('Kansas City Chiefs')?.logo).toMatch(/^https:\/\/a\.espncdn\.com\//);
	});

	it('ne reconnait pas ce qui n\'est pas une equipe NFL', () => {
		expect(api.equipe('AFC')).toBeNull();
	});
});

describe('conversion vers EspnGame', () => {
	it('prend la moneyline du bookmaker prefere, pour les deux camps', () => {
		// fanduel est dans la liste de preference, bovada non.
		expect(api.moneylines(EVENEMENT_COTES)).toEqual({ home: -400, away: 320, bookmaker: 'fanduel' });
	});

	it('convertit un match a venir avec ses cotes', () => {
		const g = api.depuisOdds(EVENEMENT_COTES, MAINTENANT)!;
		expect(g).toMatchObject({
			id: 'e912',
			status: 'scheduled',
			home: { abbreviation: 'KC' },
			away: { abbreviation: 'LV' },
			odds: { moneylineHome: -400, moneylineAway: 320 }
		});
	});

	it('ignore un match dont une equipe est inconnue', () => {
		expect(api.depuisOdds({ ...EVENEMENT_COTES, home_team: 'AFC' }, MAINTENANT)).toBeNull();
	});

	it('lit un score final', () => {
		const g = api.depuisScores(
			{
				id: 'e1',
				commence_time: MAINTENANT - 4 * 3600,
				completed: true,
				home_team: 'Detroit Lions',
				away_team: 'Green Bay Packers',
				scores: [
					{ name: 'Detroit Lions', score: '24' },
					{ name: 'Green Bay Packers', score: '17' }
				]
			},
			MAINTENANT
		)!;
		expect(g).toMatchObject({ status: 'final', scoreHome: 24, scoreAway: 17 });
	});

	it('distingue en cours et a venir par le coup d\'envoi', () => {
		const base = {
			id: 'e2',
			completed: false,
			home_team: 'Detroit Lions',
			away_team: 'Green Bay Packers',
			scores: null
		};
		expect(api.depuisScores({ ...base, commence_time: MAINTENANT - 600 }, MAINTENANT)?.status).toBe('in');
		expect(api.depuisScores({ ...base, commence_time: MAINTENANT + 600 }, MAINTENANT)?.status).toBe('scheduled');
	});
});

describe('rattachement aux matchs deja en base', () => {
	it('reprend l\'identifiant ESPN d\'un match existant, pour ne pas le dupliquer', () => {
		const { db } = m.db;
		const { weeks, games } = m.schema;
		const semaine = db
			.insert(weeks)
			.values({ season: 2026, seasontype: 2, number: 13, label: 'Semaine 13', status: 'ouverte' })
			.returning({ id: weeks.id })
			.get().id;
		db.insert(games)
			.values({
				id: '401772900', // identifiant ESPN
				weekId: semaine,
				homeAbbr: 'KC',
				homeName: 'Kansas City Chiefs',
				awayAbbr: 'LV',
				awayName: 'Las Vegas Raiders',
				kickoffUtc: MAINTENANT + 86400 - 60, // a la minute pres
				status: 'scheduled',
				updatedAt: 1
			})
			.run();

		const [g] = api.rattacher([api.depuisOdds(EVENEMENT_COTES, MAINTENANT)!]);
		expect(g.id).toBe('401772900');

		// Memes equipes trois semaines plus tard : c'est un autre match.
		const revanche = api.depuisOdds(
			{ ...EVENEMENT_COTES, id: 'e999', commence_time: MAINTENANT + 22 * 86400 },
			MAINTENANT
		)!;
		expect(api.rattacher([revanche])[0].id).toBe('e999');
	});
});

describe('appels a l\'API', () => {
	it('demande les scores sur trois jours et releve le quota', async () => {
		const espion = vi.spyOn(globalThis, 'fetch').mockResolvedValue(reponse([], 200, '398'));
		await api.matchsAvecScores();

		const url = new URL(String(espion.mock.calls[0][0]));
		expect(url.pathname).toBe('/v4/sports/americanfootball_nfl/scores/');
		// Sans daysFrom, un match termine entre deux polls disparaitrait ; trois
		// jours (le maximum) rattrapent un week-end de panne.
		expect(url.searchParams.get('daysFrom')).toBe('3');
		expect(url.searchParams.get('dateFormat')).toBe('unix');
		expect(api.dernierQuota()).toMatchObject({ restants: 398, utilises: 88, dernierCout: 2 });
	});

	it('demande les cotes en moneyline americaine, une region', async () => {
		const espion = vi.spyOn(globalThis, 'fetch').mockResolvedValue(reponse([EVENEMENT_COTES]));
		const matchs = await api.matchsAvecCotes();

		const url = new URL(String(espion.mock.calls[0][0]));
		expect(url.searchParams.get('markets')).toBe('h2h');
		expect(url.searchParams.get('regions')).toBe('us');
		expect(url.searchParams.get('oddsFormat')).toBe('american');
		expect(matchs).toHaveLength(1);
	});

	it('ne reessaie pas une cle refusee, et ne la laisse pas fuiter', async () => {
		const espion = vi
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(reponse({ message: 'API key is invalid' }, 401));

		const erreur = await api.matchsAvecScores().catch((e: Error) => e);
		expect(espion).toHaveBeenCalledTimes(1);
		expect(String(erreur)).toMatch(/HTTP 401/);
		// L'URL appelee porte la cle ; le message, qui finit dans le journal admin, non.
		expect(String(erreur)).not.toContain('cle-secrete-de-test');
	});
});
