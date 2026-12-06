import { and, eq, inArray, isNull, lte, ne } from 'drizzle-orm';
import { db } from './db';
import { games, oddsSnapshots, settings, weeks } from './db/schema';
import {
	enrichOdds,
	getCurrentPeriod,
	getScoreboard,
	periodesCandidates,
	type EspnGame
} from './espn';
import { mockEnabled, mockPollGames } from './espn-mock';
import { getScoringConfig, getSetting, currentSeason } from './settings';
import { matchsAvecCotes, matchsAvecScores, oddsApiActive } from './odds-api';
import { semaineNfl } from './semaines-nfl';
import { stakesFromMoneylines } from '$lib/scoring';
import { SEASONTYPE_PLAYOFFS, SEASONTYPE_PRESEASON, SEASONTYPE_REGULAR } from '$lib/nfl';
import { ensureWeek } from './weeks';
import { logger } from './logger';
import { now } from '$lib/time';

export interface SyncResult {
	season: number;
	seasontype: number;
	week: number;
	weekId: number;
	weekLabel: string;
	gamesUpserted: number;
	snapshotsCreated: number;
	snapshotsSkipped: number;
	fallbacks: string[];
}

/**
 * Ecrit / met a jour les matchs d'une semaine. Ne touche jamais aux cotes.
 * Un score corrige a la main par un admin (`manual_override`) n'est pas ecrase.
 */
export function upsertGames(weekId: number, espnGames: EspnGame[]): number {
	const ts = now();
	let count = 0;

	db.transaction(() => {
		for (const g of espnGames) {
			const existing = db.select().from(games).where(eq(games.id, g.id)).get();
			const neutralized = g.status === 'postponed' || g.status === 'canceled' ? 1 : 0;

			if (!existing) {
				db.insert(games)
					.values({
						id: g.id,
						weekId,
						homeTeamId: g.home.id,
						homeAbbr: g.home.abbreviation,
						homeName: g.home.displayName,
						homeLogo: g.home.logo,
						awayTeamId: g.away.id,
						awayAbbr: g.away.abbreviation,
						awayName: g.away.displayName,
						awayLogo: g.away.logo,
						kickoffUtc: g.kickoffUtc,
						status: g.status,
						statusDetail: g.statusDetail,
						scoreHome: g.scoreHome,
						scoreAway: g.scoreAway,
						neutralized,
						updatedAt: ts
					})
					.run();
				count++;
				continue;
			}

			const patch: Record<string, unknown> = {
				weekId,
				homeTeamId: g.home.id,
				homeAbbr: g.home.abbreviation,
				homeName: g.home.displayName,
				homeLogo: g.home.logo,
				awayTeamId: g.away.id,
				awayAbbr: g.away.abbreviation,
				awayName: g.away.displayName,
				awayLogo: g.away.logo,
				kickoffUtc: g.kickoffUtc,
				neutralized
			};

			// Une correction manuelle fait autorite sur le flux ESPN.
			if (existing.manualOverride !== 1) {
				patch.status = g.status;
				patch.statusDetail = g.statusDetail;
				patch.scoreHome = g.scoreHome;
				patch.scoreAway = g.scoreAway;
			}

			// `updated_at` ne bouge que si quelque chose a reellement change : le
			// recalcul des points s'appuie dessus pour savoir ce qui est a refaire.
			const changed = Object.entries(patch).some(
				([key, value]) => (existing as Record<string, unknown>)[key] !== value
			);
			if (!changed) continue;

			patch.updatedAt = ts;
			db.update(games).set(patch).where(eq(games.id, g.id)).run();
			count++;
		}
	});

	return count;
}

export interface SnapshotWriteResult {
	created: number;
	skipped: number;
	fallbacks: string[];
}

/**
 * Fige le bareme d'une liste de matchs. Extrait de `runSnapshot` pour que la
 * creation d'une semaine de test passe exactement par le meme code : un rejeu
 * doit produire des points de base calcules comme en vrai, sinon il ne teste
 * rien.
 *
 * **A appeler dans une transaction** — la fonction n'en ouvre pas, pour rester
 * combinable avec la mise a jour de la semaine qui la suit.
 */
export function writeSnapshots(espnGames: EspnGame[], force = false): SnapshotWriteResult {
	const cfg = getScoringConfig();
	const ts = now();
	let created = 0;
	let skipped = 0;
	const fallbacks: string[] = [];

	for (const g of espnGames) {
		const existing = db.select().from(oddsSnapshots).where(eq(oddsSnapshots.gameId, g.id)).get();
		if (existing && !force) {
			skipped++;
			if (existing.fallback === 1) fallbacks.push(`${g.away.abbreviation} @ ${g.home.abbreviation}`);
			continue;
		}

		const stakes = stakesFromMoneylines(g.odds?.moneylineHome, g.odds?.moneylineAway, cfg);
		if (stakes.fallback) fallbacks.push(`${g.away.abbreviation} @ ${g.home.abbreviation}`);

		const values = {
			gameId: g.id,
			moneylineHome: g.odds?.moneylineHome ?? null,
			moneylineAway: g.odds?.moneylineAway ?? null,
			spread: g.odds?.spread ?? null,
			overUnder: g.odds?.overUnder ?? null,
			pHome: stakes.pHome,
			pAway: stakes.pAway,
			basePointsHome: stakes.basePointsHome,
			basePointsAway: stakes.basePointsAway,
			fallback: stakes.fallback ? 1 : 0,
			provider: g.odds?.provider ?? null,
			rawJson: JSON.stringify(g.odds?.raw ?? null),
			capturedAt: ts
		};

		db.insert(oddsSnapshots)
			.values(values)
			.onConflictDoUpdate({ target: oddsSnapshots.gameId, set: values })
			.run();
		created++;
	}

	return { created, skipped, fallbacks };
}

/**
 * Au-dela de ce delai, la semaine suivante est trop lointaine pour qu'on fige
 * son bareme : les cotes bougeraient encore beaucoup, et le snapshot du
 * mercredi d'apres ne les reecrirait pas (il est idempotent). Sept jours, c'est
 * assez pour attraper la semaine suivante des le mercredi et pas assez pour
 * ouvrir la semaine 1 de la saison reguliere depuis la presaison.
 */
const AVANCE_MAX_S = 7 * 24 * 3600;

/**
 * Quelle semaine figer quand l'admin n'en impose aucune.
 *
 * ESPN annonce la semaine *en cours*, or le mercredi matin ses matchs sont
 * joues : la bonne cible est la suivante. On prend donc la premiere periode du
 * calendrier qui a encore un kickoff devant elle, a moins de sept jours. En
 * presaison c'est indispensable — les fenetres du calendrier basculent le jeudi,
 * ESPN annonce donc encore la semaine passee au moment du snapshot.
 *
 * Sans candidate exploitable (hors saison, reseau capricieux sur une semaine),
 * on retombe sur ce qu'annonce ESPN : le comportement d'avant.
 */
async function cibleAutomatique(season: number): Promise<{ seasontype: number; week: number }> {
	const periode = await getCurrentPeriod();
	const maintenant = now();

	for (const candidate of periodesCandidates(periode, periode.calendar)) {
		try {
			const { parsed } = await getScoreboard(season, candidate.seasontype, candidate.week);
			const prochainKickoff = parsed.games
				.map((g) => g.kickoffUtc)
				.filter((k) => k > maintenant)
				.sort((a, b) => a - b)[0];

			if (prochainKickoff !== undefined && prochainKickoff - maintenant <= AVANCE_MAX_S) {
				return candidate;
			}
		} catch (error) {
			logger.warn(
				`Ciblage du snapshot : ${season} / type ${candidate.seasontype} / semaine ` +
					`${candidate.week} illisible (${(error as Error).message})`
			);
		}
	}

	return { seasontype: periode.seasontype, week: periode.week };
}

/**
 * Semaine a figer et ses matchs, depuis The Odds API, en un seul appel
 * (1 credit).
 *
 * La source ne connait pas les semaines : la cible est celle du prochain coup
 * d'envoi a moins de sept jours (meme regle que `cibleAutomatique`), et les
 * matchs sont ranges par `semaineNfl()`. Elle ne renvoie que des matchs a venir
 * ou en cours : une semaine passee ne peut donc pas etre re-figee par ce
 * chemin, et le dire vaut mieux que creer une semaine vide.
 */
async function snapshotOddsApi(
	season: number,
	options: { seasontype?: number; week?: number }
): Promise<{ seasontype: number; week: number; matchs: EspnGame[] }> {
	const tous = await matchsAvecCotes();
	const maintenant = now();

	let cible: { seasontype: number; week: number };
	if (options.seasontype !== undefined && options.week !== undefined) {
		cible = { seasontype: options.seasontype, week: options.week };
	} else {
		const prochain = tous
			.filter((g) => g.kickoffUtc > maintenant && g.kickoffUtc - maintenant <= AVANCE_MAX_S)
			.sort((a, b) => a.kickoffUtc - b.kickoffUtc)[0];
		const semaine = prochain ? semaineNfl(prochain.kickoffUtc, season) : null;
		if (!semaine) {
			throw new Error(
				`The Odds API n'annonce aucun match de la saison ${season} dans les 7 prochains jours.`
			);
		}
		cible = semaine;
	}

	const matchs = tous.filter((g) => {
		const s = semaineNfl(g.kickoffUtc, season);
		return s !== null && s.seasontype === cible.seasontype && s.week === cible.week;
	});
	if (matchs.length === 0) {
		throw new Error(
			`The Odds API ne renvoie aucun match pour ${season} / type ${cible.seasontype} / ` +
				`semaine ${cible.week} : elle ne connait que les matchs a venir ou en cours.`
		);
	}
	return { ...cible, matchs };
}

/**
 * Snapshot hebdomadaire (spec 3, mercredi 09:00) : fige le bareme de la semaine
 * puis ouvre les pronostics.
 *
 * Idempotent : une ligne `odds_snapshots` deja presente n'est jamais reecrite,
 * sauf `force` explicite depuis l'admin. C'est ce qui garantit le critere
 * d'acceptation 2 (les enjeux affiches ne bougent plus).
 */
export async function runSnapshot(
	options: {
		season?: number;
		seasontype?: number;
		week?: number;
		force?: boolean;
		open?: boolean;
	} = {}
): Promise<SyncResult> {
	const season = options.season ?? currentSeason();

	let seasontype: number;
	let week: number;
	/** Matchs deja fournis, cotes comprises, quand la source est The Odds API. */
	let matchsFournis: EspnGame[] | null = null;

	if (oddsApiActive()) {
		const fourni = await snapshotOddsApi(season, options);
		seasontype = fourni.seasontype;
		week = fourni.week;
		matchsFournis = fourni.matchs;
	} else if (options.seasontype !== undefined && options.week !== undefined) {
		seasontype = options.seasontype;
		week = options.week;
	} else {
		const cible = await cibleAutomatique(season);
		seasontype = options.seasontype ?? cible.seasontype ?? SEASONTYPE_REGULAR;
		week = options.week ?? cible.week;
	}

	if (!Number.isFinite(week) || week < 1) {
		throw new Error('Impossible de determiner la semaine courante depuis ESPN');
	}

	// La presaison est jouable (elle porte ses propres libelles, cf. weekLabel),
	// la saison reguliere et les playoffs aussi. Le type 4 — hors-saison — n'a
	// aucun match a proposer : on refuse plutot que de creer une semaine vide.
	if (
		seasontype !== SEASONTYPE_PRESEASON &&
		seasontype !== SEASONTYPE_REGULAR &&
		seasontype !== SEASONTYPE_PLAYOFFS
	) {
		throw new Error(
			`Snapshot refuse : ESPN annonce le type de saison ${seasontype} (hors-saison). ` +
				`Seuls la presaison (1), la saison reguliere (2) et les playoffs (3) sont ` +
				`pris en compte. Relance avec un type explicite si c'est volontaire.`
		);
	}

	// Une semaine de test occupe une place dans la meme table que les vraies.
	// Sans ce garde-fou, un snapshot lance sur son numero la reprendrait en
	// silence : les fixtures seraient remplacees par de vrais matchs, et les
	// pronostics de test se retrouveraient rattaches a une vraie semaine.
	const occupant = db
		.select({ testKind: weeks.testKind, label: weeks.label })
		.from(weeks)
		.where(and(eq(weeks.season, season), eq(weeks.seasontype, seasontype), eq(weeks.number, week)))
		.get();
	if (occupant?.testKind) {
		throw new Error(
			`Snapshot refuse : ${season} / type ${seasontype} / semaine ${week} est occupee par ` +
				`la semaine de test « ${occupant.label} » (${occupant.testKind}). Purge-la d'abord.`
		);
	}

	let matchsSemaine: EspnGame[];
	let raw: unknown = null;
	if (matchsFournis) {
		matchsSemaine = matchsFournis;
	} else {
		const scoreboard = await getScoreboard(season, seasontype, week);
		if (scoreboard.parsed.games.length === 0) {
			throw new Error(
				`Aucun match renvoye par ESPN pour ${season} / type ${seasontype} / semaine ${week}`
			);
		}
		matchsSemaine = scoreboard.parsed.games;
		raw = scoreboard.raw;
	}

	const weekRow = ensureWeek(season, seasontype, week);
	const gamesUpserted = upsertGames(weekRow.id, matchsSemaine);

	// Avec ESPN, complete les cotes manquantes via la core API avant de figer le
	// bareme. The Odds API, elle, fournit les cotes avec les matchs.
	const enriched = matchsFournis ? matchsFournis : await enrichOdds(matchsSemaine);

	const ts = now();
	let snapshotsCreated = 0;
	let snapshotsSkipped = 0;
	let fallbacks: string[] = [];

	db.transaction(() => {
		const ecrit = writeSnapshots(enriched, options.force === true);
		snapshotsCreated = ecrit.created;
		snapshotsSkipped = ecrit.skipped;
		fallbacks = ecrit.fallbacks;

		db.update(weeks)
			.set({
				snapshotAt: ts,
				status: options.open === false ? weekRow.status : 'ouverte'
			})
			.where(eq(weeks.id, weekRow.id))
			.run();
	});

	// Trace brute du scoreboard pour l'audit du bareme.
	logger.info(
		`Snapshot ${season}/T${seasontype}/S${week} : ${gamesUpserted} matchs, ` +
			`${snapshotsCreated} baremes figes, ${snapshotsSkipped} conserves, ` +
			`${fallbacks.length} repli(s)` +
			(fallbacks.length ? ` -> ${fallbacks.join(', ')}` : ''),
		{ source: matchsFournis ? 'odds-api' : 'espn', rawBytes: JSON.stringify(raw).length }
	);

	return {
		season,
		seasontype,
		week,
		weekId: weekRow.id,
		weekLabel: weekRow.label,
		gamesUpserted,
		snapshotsCreated,
		snapshotsSkipped,
		fallbacks
	};
}

type WeekACarafraichir = {
	id: number;
	seasontype: number;
	number: number;
	testKind: string | null;
	sourceSeason: number | null;
	sourceSeasontype: number | null;
	sourceNumber: number | null;
};

/**
 * D'ou viennent les matchs d'une semaine lors d'un poll. Trois cas :
 *
 *  - simulation : du client factice, jamais du reseau, et uniquement si
 *    MOCK_ESPN=1. La variable retiree, la semaine se fige sur place au lieu de
 *    partir chercher une « semaine 90 » qui n'existe pas chez ESPN ;
 *  - rejeu      : des coordonnees d'origine (2025 / 2 / 1), pas de celles sous
 *    lesquelles la semaine est rangee dans la saison courante ;
 *  - vraie semaine : inchange.
 */
async function matchsAJour(w: WeekACarafraichir, season: number): Promise<EspnGame[] | null> {
	if (w.testKind === 'simulation') {
		if (!mockEnabled()) {
			logger.warn(
				`Semaine de simulation ${w.number} ignoree par le poll : MOCK_ESPN n'est pas a 1.`
			);
			return null;
		}
		const stored = db
			.select({ id: games.id, kickoffUtc: games.kickoffUtc })
			.from(games)
			.where(eq(games.weekId, w.id))
			.all();
		return mockPollGames(stored, now());
	}

	const { parsed } = await getScoreboard(
		w.sourceSeason ?? season,
		w.sourceSeasontype ?? w.seasontype,
		w.sourceNumber ?? w.number
	);
	return parsed.games;
}

/** Horodatage du dernier releve de scores aupres de The Odds API. */
const CLE_DERNIER_RELEVE = 'odds_api.dernier_releve';

function dernierReleve(): number | null {
	const ligne = db.select().from(settings).where(eq(settings.key, CLE_DERNIER_RELEVE)).get();
	const n = ligne ? Number(ligne.value) : NaN;
	return Number.isFinite(n) ? n : null;
}

function noterReleve(ts: number): void {
	db.insert(settings)
		.values({ key: CLE_DERNIER_RELEVE, value: String(ts), updatedAt: ts })
		.onConflictDoUpdate({ target: settings.key, set: { value: String(ts), updatedAt: ts } })
		.run();
}

/** Un vrai match de la saison a-t-il commence sans etre termine ? */
function matchEnJeu(season: number): boolean {
	const ligne = db
		.select({ id: games.id })
		.from(games)
		.innerJoin(weeks, eq(weeks.id, games.weekId))
		.where(
			and(
				eq(weeks.season, season),
				isNull(weeks.testKind),
				eq(games.neutralized, 0),
				inArray(games.status, ['scheduled', 'in']),
				lte(games.kickoffUtc, now())
			)
		)
		.get();
	return ligne !== undefined;
}

/**
 * Scores de The Odds API, quand il y a lieu de les demander.
 *
 * Chaque appel coute 2 credits sur un quota de 500 par mois. On n'appelle donc
 * que si un match est **en jeu** — commence et pas termine — et pas plus d'une
 * fois par `scores.intervalle_min`. Hors des fenetres de match, le poll tourne
 * a vide et ne coute rien.
 */
async function scoresFournisseur(
	season: number
): Promise<{ matchs: EspnGame[] | null; note: string | null }> {
	if (!matchEnJeu(season)) {
		return { matchs: null, note: 'aucun match en jeu : releve des scores inutile' };
	}
	const intervalle = getSetting('scores.intervalle_min') * 60;
	const dernier = dernierReleve();
	const maintenant = now();
	if (dernier !== null && maintenant - dernier < intervalle) {
		const reste = Math.ceil((intervalle - (maintenant - dernier)) / 60);
		return { matchs: null, note: `prochain releve des scores dans ${reste} min` };
	}
	const matchs = await matchsAvecScores();
	noterReleve(maintenant);
	return { matchs, note: null };
}

export interface SyncReport {
	weeks: number;
	games: number;
	finals: number;
	/** Pourquoi le fournisseur n'a pas ete interroge, s'il ne l'a pas ete. */
	note: string | null;
	/**
	 * Une ligne par semaine dont le rafraichissement a echoue. Une semaine qui
	 * echoue n'empeche pas les autres d'etre traitees, mais l'echec **remonte** :
	 * c'est a l'appelant de faire echouer la tache, pour que le journal admin et
	 * l'etat du systeme le montrent.
	 */
	echecs: string[];
}

/**
 * Rafraichit statuts et scores des semaines encore en cours, sans jamais
 * toucher au bareme fige.
 */
export async function syncScores(): Promise<SyncReport> {
	const season = currentSeason();

	// On rafraichit toute semaine ouverte, plus toute semaine contenant encore
	// des matchs non termines.
	const candidates = db
		.select({
			id: weeks.id,
			seasontype: weeks.seasontype,
			number: weeks.number,
			testKind: weeks.testKind,
			sourceSeason: weeks.sourceSeason,
			sourceSeasontype: weeks.sourceSeasontype,
			sourceNumber: weeks.sourceNumber
		})
		.from(weeks)
		.where(and(eq(weeks.season, season), ne(weeks.status, 'a_venir')))
		.all();

	let touchedGames = 0;
	let finals = 0;
	let touchedWeeks = 0;
	const echecs: string[] = [];

	/*
	 * Avec The Odds API, un seul appel sert toutes les vraies semaines : la
	 * source renvoie tous les matchs d'un coup, et chaque appel est facture.
	 * Les semaines de test gardent leur propre chemin (fixtures, rejeu ESPN).
	 */
	let fourni: { matchs: EspnGame[] | null; note: string | null } | null = null;
	let fournisseurEnEchec = false;
	if (oddsApiActive() && candidates.some((w) => w.testKind === null)) {
		try {
			fourni = await scoresFournisseur(season);
		} catch (error) {
			const message = `The Odds API : ${(error as Error).message}`;
			logger.error(`Poll des scores en echec — ${message}`);
			echecs.push(message);
			fournisseurEnEchec = true;
		}
	}

	for (const w of candidates) {
		const pending = db
			.select({ id: games.id })
			.from(games)
			.where(and(eq(games.weekId, w.id), inArray(games.status, ['scheduled', 'in'])))
			.all();
		if (pending.length === 0) continue;

		try {
			let espnGames: EspnGame[] | null;
			if (oddsApiActive() && w.testKind === null) {
				if (fournisseurEnEchec || !fourni?.matchs) continue;
				// Seuls les matchs de cette semaine encore en attente : le
				// fournisseur renvoie toute la ligue, et un match deja final en
				// base n'a rien a recevoir.
				const attendus = new Set(pending.map((p) => p.id));
				espnGames = fourni.matchs.filter((g) => attendus.has(g.id));
			} else {
				espnGames = await matchsAJour(w, season);
			}
			if (!espnGames || espnGames.length === 0) continue;
			touchedGames += upsertGames(w.id, espnGames);
			finals += espnGames.filter((g) => g.status === 'final').length;
			touchedWeeks++;
		} catch (error) {
			// Jusqu'ici l'erreur s'arretait au log du conteneur : la tache finissait
			// « ok » avec zero match rafraichi, et l'admin ne voyait rien. Elle est
			// desormais rapportee, pour que la tache echoue en clair.
			const message = `T${w.seasontype}/S${w.number} : ${(error as Error).message}`;
			logger.error(`Poll des scores en echec pour ${message}`);
			echecs.push(message);
		}
	}

	return { weeks: touchedWeeks, games: touchedGames, finals, echecs, note: fourni?.note ?? null };
}
