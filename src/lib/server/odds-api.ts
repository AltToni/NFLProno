/**
 * Client de The Odds API (https://the-odds-api.com), source de donnees de la
 * production depuis decembre 2026.
 *
 * Pourquoi pas ESPN : son API publique repond HTTP 403 aux requetes venant du
 * VPS (plage d'adresses d'hebergeur filtree), alors qu'elle sert normalement une
 * connexion residentielle. The Odds API, elle, est faite pour etre appelee
 * depuis un serveur, avec une cle, et ses conditions autorisent a stocker et
 * afficher ses donnees.
 *
 * Le module renvoie les memes objets `EspnGame` que le client ESPN : le
 * snapshot, le poll, `upsertGames` et `writeSnapshots` n'ont pas a savoir d'ou
 * viennent les matchs.
 *
 * Deux contraintes de la source se retrouvent ici :
 *  - **pas de semaines** : les matchs sont ranges par `semaineNfl()`, d'apres
 *    leur coup d'envoi ;
 *  - **un quota** (500 credits / mois en offre gratuite) : chaque appel en
 *    consomme, d'ou un poll espace et le releve du quota restant.
 */

import { and, eq, gte, lte } from 'drizzle-orm';
import { db } from './db';
import { games, settings } from './db/schema';
import { logger } from './logger';
import { now } from '$lib/time';
import type { EspnGame, EspnTeam } from './espn';
import EQUIPES from './equipes-nfl.json';

const BASE = 'https://api.the-odds-api.com/v4/sports/americanfootball_nfl';

/**
 * Bookmakers par ordre de preference pour la moneyline. Le premier present
 * fait foi pour tout le match : melanger deux bookmakers entre les deux camps
 * fausserait le retrait de la marge.
 */
const BOOKMAKERS_PREFERES = ['draftkings', 'fanduel', 'betmgm', 'williamhill_us', 'betrivers'];

/** Cle du releve de quota dans la table `settings` (hors reglages editables). */
const CLE_QUOTA = 'odds_api.quota';

export function oddsApiActive(): boolean {
	return Boolean(process.env.ODDS_API_KEY?.trim());
}

// ---------------------------------------------------------------------------
// Equipes
// ---------------------------------------------------------------------------

/**
 * The Odds API nomme les equipes en toutes lettres (« Kansas City Chiefs »),
 * sans abreviation ni logo. La table des 32 equipes, relevee une fois sur ESPN,
 * fournit les deux — et les memes abreviations que les matchs deja en base, ce
 * qui permet de les reconnaitre.
 */
const PAR_NOM = new Map<string, EspnTeam>(
	(EQUIPES as EspnTeam[]).map((e) => [e.displayName.toLowerCase(), e])
);

export function equipe(nom: string): EspnTeam | null {
	return PAR_NOM.get(nom.trim().toLowerCase()) ?? null;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export interface Quota {
	restants: number | null;
	utilises: number | null;
	dernierCout: number | null;
	releveLe: number;
}

class OddsApiError extends Error {}

async function appeler<T>(chemin: string, params: Record<string, string>): Promise<T> {
	const cle = process.env.ODDS_API_KEY?.trim();
	if (!cle) throw new OddsApiError('ODDS_API_KEY absente');

	const url = new URL(`${BASE}/${chemin}`);
	for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
	url.searchParams.set('apiKey', cle);

	// L'URL porte la cle : elle ne doit apparaitre dans aucun message d'erreur.
	const affichable = `${BASE}/${chemin}`;

	let derniere: unknown;
	for (let essai = 0; essai < 3; essai++) {
		try {
			const res = await fetch(url, {
				signal: AbortSignal.timeout(12_000),
				headers: { accept: 'application/json' }
			});
			enregistrerQuota(res.headers);

			// 401 (cle invalide) et 422 (parametre refuse) ne passeront pas mieux
			// au deuxieme essai, et chaque essai coute peut-etre un credit.
			if (res.status === 401 || res.status === 422) {
				throw new OddsApiError(`HTTP ${res.status} sur ${affichable} : ${await res.text()}`);
			}
			if (!res.ok) throw new Error(`HTTP ${res.status} sur ${affichable}`);
			return (await res.json()) as T;
		} catch (error) {
			if (error instanceof OddsApiError) throw error;
			derniere = error;
			if (essai < 2) await new Promise((r) => setTimeout(r, 1000 * 2 ** essai));
		}
	}
	throw derniere instanceof Error ? derniere : new Error(String(derniere));
}

function nombre(valeur: string | null): number | null {
	if (valeur === null || valeur.trim() === '') return null;
	const n = Number(valeur);
	return Number.isFinite(n) ? n : null;
}

function enregistrerQuota(headers: Headers): void {
	const quota: Quota = {
		restants: nombre(headers.get('x-requests-remaining')),
		utilises: nombre(headers.get('x-requests-used')),
		dernierCout: nombre(headers.get('x-requests-last')),
		releveLe: now()
	};
	if (quota.restants === null && quota.utilises === null) return;
	const valeur = JSON.stringify(quota);
	db.insert(settings)
		.values({ key: CLE_QUOTA, value: valeur, updatedAt: quota.releveLe })
		.onConflictDoUpdate({ target: settings.key, set: { value: valeur, updatedAt: quota.releveLe } })
		.run();
}

/** Dernier releve du quota, ou `null` si l'API n'a encore jamais ete appelee. */
export function dernierQuota(): Quota | null {
	const ligne = db.select().from(settings).where(eq(settings.key, CLE_QUOTA)).get();
	if (!ligne) return null;
	try {
		return JSON.parse(ligne.value) as Quota;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Formes renvoyees par l'API (documentation v4)
// ---------------------------------------------------------------------------

interface OddsEvent {
	id: string;
	commence_time: number;
	home_team: string;
	away_team: string;
	bookmakers?: {
		key: string;
		markets?: { key: string; outcomes?: { name: string; price: number }[] }[];
	}[];
}

interface ScoresEvent {
	id: string;
	commence_time: number;
	completed: boolean;
	home_team: string;
	away_team: string;
	scores: { name: string; score: string }[] | null;
}

// ---------------------------------------------------------------------------
// Conversion vers EspnGame
// ---------------------------------------------------------------------------

/** Les deux equipes d'un evenement, ou `null` si l'une est inconnue. */
function equipes(e: { home_team: string; away_team: string; id: string }) {
	const home = equipe(e.home_team);
	const away = equipe(e.away_team);
	if (!home || !away) {
		// Pro Bowl (AFC / NFC) ou nouveau nom d'equipe : rien a pronostiquer, ou
		// une table a mettre a jour. Dans les deux cas, ne rien inventer.
		logger.warn(`The Odds API : equipe inconnue, match ${e.id} ignore (${e.away_team} @ ${e.home_team})`);
		return null;
	}
	return { home, away };
}

/**
 * Moneylines du premier bookmaker prefere qui cote les deux camps, sinon du
 * premier qui les cote. `null` si aucun : le snapshot appliquera alors le
 * repli 50/50, comme avec ESPN.
 */
export function moneylines(e: OddsEvent): { home: number; away: number; bookmaker: string } | null {
	const candidats = [...(e.bookmakers ?? [])].sort((a, b) => {
		const ra = BOOKMAKERS_PREFERES.indexOf(a.key);
		const rb = BOOKMAKERS_PREFERES.indexOf(b.key);
		return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb);
	});
	for (const b of candidats) {
		const h2h = b.markets?.find((m) => m.key === 'h2h');
		const home = h2h?.outcomes?.find((o) => o.name === e.home_team)?.price;
		const away = h2h?.outcomes?.find((o) => o.name === e.away_team)?.price;
		if (typeof home === 'number' && typeof away === 'number' && home !== 0 && away !== 0) {
			return { home, away, bookmaker: b.key };
		}
	}
	return null;
}

export function depuisOdds(e: OddsEvent, maintenant = now()): EspnGame | null {
	const camps = equipes(e);
	if (!camps) return null;
	const ml = moneylines(e);
	return {
		id: e.id,
		kickoffUtc: e.commence_time,
		// L'endpoint des cotes ne renvoie jamais de match termine.
		status: e.commence_time <= maintenant ? 'in' : 'scheduled',
		statusDetail: null,
		home: camps.home,
		away: camps.away,
		scoreHome: null,
		scoreAway: null,
		odds: ml
			? {
					provider: ml.bookmaker,
					moneylineHome: ml.home,
					moneylineAway: ml.away,
					spread: null,
					overUnder: null,
					raw: e
				}
			: null
	};
}

export function depuisScores(e: ScoresEvent, maintenant = now()): EspnGame | null {
	const camps = equipes(e);
	if (!camps) return null;
	const score = (nom: string) => {
		const s = e.scores?.find((x) => x.name === nom)?.score;
		const n = s === undefined ? NaN : Number(s);
		return Number.isFinite(n) ? n : null;
	};
	const scoreHome = score(e.home_team);
	const scoreAway = score(e.away_team);
	const status: EspnGame['status'] = e.completed
		? 'final'
		: e.commence_time <= maintenant
			? 'in'
			: 'scheduled';
	return {
		id: e.id,
		kickoffUtc: e.commence_time,
		status,
		statusDetail: null,
		home: camps.home,
		away: camps.away,
		// Un match « final » sans score serait note 0-0, soit un nul : on garde
		// alors le statut en cours plutot que de calculer des points faux.
		scoreHome,
		scoreAway,
		odds: null
	};
}

// ---------------------------------------------------------------------------
// Rattachement aux matchs deja en base
// ---------------------------------------------------------------------------

/** Ecart maximal de coup d'envoi pour reconnaitre un meme match. */
const TOLERANCE_KICKOFF = 36 * 3600;

/**
 * Remplace l'identifiant du fournisseur par celui du match deja en base quand il
 * existe — memes equipes, coup d'envoi proche.
 *
 * Indispensable au passage d'ESPN a The Odds API : les matchs de la semaine en
 * cours portent un identifiant ESPN. Sans ce rattachement, `upsertGames` les
 * dupliquerait sous l'identifiant du fournisseur, et les pronostics deja
 * saisis resteraient accroches a des matchs que plus rien ne met a jour.
 */
export function rattacher(matchs: EspnGame[]): EspnGame[] {
	return matchs.map((m) => {
		const existant = db
			.select({ id: games.id })
			.from(games)
			.where(
				and(
					eq(games.homeAbbr, m.home.abbreviation),
					eq(games.awayAbbr, m.away.abbreviation),
					gte(games.kickoffUtc, m.kickoffUtc - TOLERANCE_KICKOFF),
					lte(games.kickoffUtc, m.kickoffUtc + TOLERANCE_KICKOFF)
				)
			)
			.get();
		return existant ? { ...m, id: existant.id } : m;
	});
}

// ---------------------------------------------------------------------------
// API publique
// ---------------------------------------------------------------------------

/**
 * Matchs a venir et en cours, avec leurs moneylines. Un seul appel, quel que
 * soit le nombre de matchs : 1 credit (1 marche x 1 region).
 */
export async function matchsAvecCotes(): Promise<EspnGame[]> {
	const brut = await appeler<OddsEvent[]>('odds/', {
		regions: 'us',
		markets: 'h2h',
		oddsFormat: 'american',
		dateFormat: 'unix'
	});
	const maintenant = now();
	return rattacher(
		brut.map((e) => depuisOdds(e, maintenant)).filter((g): g is EspnGame => g !== null)
	);
}

/**
 * Matchs en cours, a venir et termines depuis trois jours, avec leurs scores.
 *
 * `daysFrom` est indispensable : sans lui, un match termine entre deux polls
 * disparaitrait de la reponse sans qu'on ait jamais vu son score final. Trois
 * jours, le maximum de l'API, pour le meme prix qu'un seul : un poll en panne
 * tout un week-end se rattrape encore le lundi.
 */
export async function matchsAvecScores(): Promise<EspnGame[]> {
	const brut = await appeler<ScoresEvent[]>('scores/', { daysFrom: '3', dateFormat: 'unix' });
	const maintenant = now();
	return rattacher(
		brut
			.map((e) => depuisScores(e, maintenant))
			.filter((g): g is EspnGame => g !== null)
			// Termine sans score : on ne sait pas qui a gagne, on attend.
			.map((g) =>
				g.status === 'final' && (g.scoreHome === null || g.scoreAway === null)
					? { ...g, status: 'in' as const }
					: g
			)
	);
}
