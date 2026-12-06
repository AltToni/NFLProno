import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { and, desc, eq, gte, isNull, lte, sql } from 'drizzle-orm';
import { db, sqlite } from './db';
import { cronRuns, games, oddsSnapshots, weeks } from './db/schema';
import { TASK_LABELS, type TaskName } from './cron';
import { backupDir, backupDirStatus } from './backup';
import { now } from '$lib/time';
import { dernierQuota, oddsApiActive } from './odds-api';

/**
 * Etat operationnel du systeme : ce qu'il faut regarder le mercredi matin.
 *
 * Deux principes :
 *
 *  1. La vivacite (« le process repond, la base s'ouvre ») et la fraicheur
 *     (« le dernier snapshot date d'une semaine ») sont deux choses
 *     differentes. Seule la premiere pilote le healthcheck Docker : un
 *     conteneur redemarre en boucle parce qu'on est en intersaison serait
 *     absurde.
 *  2. Les seuils sont contextuels. Hors saison, l'absence de snapshot et de
 *     poll de scores est normale — la signaler noierait le signal utile.
 */

const HEURE = 3600;
const JOUR = 24 * HEURE;

/** Age au-dela duquel une sauvegarde n'est plus rassurante (elle est quotidienne). */
const SEUIL_SAUVEGARDE = 2 * JOUR;
/** Le snapshot est hebdomadaire : au-dela de 8 jours en saison, il a saute. */
const SEUIL_SNAPSHOT = 8 * JOUR;
/** Le poll tourne toutes les 15 min pendant la fenetre de matchs. */
const SEUIL_POLL = 6 * HEURE;
/**
 * Delai apres le coup d'envoi au-dela duquel un match encore « a venir » en base
 * signale un poll en panne. Une heure : quatre polls rates, et assez de marge
 * pour un coup d'envoi retarde (meteo, prolongation du match precedent).
 */
const SEUIL_MATCH_FIGE = HEURE;
/**
 * Credits The Odds API restants : sous 100, une semaine chargee peut epuiser le
 * mois ; sous 20, le prochain dimanche n'ira pas au bout.
 */
const SEUIL_QUOTA_BAS = 100;
const SEUIL_QUOTA_CRITIQUE = 20;

export type Gravite = 'ok' | 'attention' | 'probleme';

export interface Indicateur {
	cle: string;
	libelle: string;
	gravite: Gravite;
	/** Horodatage unix de l'evenement, ou null s'il n'a jamais eu lieu. */
	horodatage: number | null;
	detail: string;
}

export interface EtatSysteme {
	/** Vivacite seule : c'est ce que suit le healthcheck. */
	vivant: boolean;
	/** Synthese de fraicheur, sans effet sur le code HTTP. */
	gravite: Gravite;
	enSaison: boolean;
	horodatage: number;
	indicateurs: Indicateur[];
	erreursCron: {
		name: string;
		libelle: string;
		startedAt: number;
		message: string | null;
	}[];
}

function pire(a: Gravite, b: Gravite): Gravite {
	const rang = { ok: 0, attention: 1, probleme: 2 };
	return rang[a] >= rang[b] ? a : b;
}

/** Sauvegarde la plus recente, tous mecanismes confondus. */
function derniereSauvegardeFichier(): { horodatage: number | null; nom: string | null } {
	// `backupDir()` plutot que de relire la variable : c'est la fonction qui
	// resout le chemin pour l'ecriture, et le diagnostic doit porter sur le
	// repertoire reellement utilise, pas sur un second calcul qui pourrait
	// deriver — notamment quand BACKUP_DIR est relatif.
	const racine = backupDir();
	if (!existsSync(racine)) return { horodatage: null, nom: null };

	let meilleur: { horodatage: number; nom: string } | null = null;

	// La racine porte les sauvegardes du cron interne, `nocturne/` celles du
	// script de l'hote. On regarde les deux : ce qui compte est de savoir si
	// une copie fraiche existe quelque part, peu importe qui l'a ecrite.
	for (const repertoire of [racine, join(racine, 'nocturne')]) {
		if (!existsSync(repertoire)) continue;
		let entrees: string[];
		try {
			entrees = readdirSync(repertoire);
		} catch {
			continue;
		}
		for (const entree of entrees) {
			if (!/\.db(\.gz)?$/.test(entree)) continue;
			try {
				const s = statSync(join(repertoire, entree));
				if (!s.isFile()) continue;
				const horodatage = Math.floor(s.mtimeMs / 1000);
				if (!meilleur || horodatage > meilleur.horodatage) {
					meilleur = { horodatage, nom: entree };
				}
			} catch {
				/* fichier disparu entre readdir et stat : sans importance */
			}
		}
	}

	return meilleur ?? { horodatage: null, nom: null };
}

function dernierSucces(name: TaskName): number | null {
	const ligne = db
		.select({ startedAt: cronRuns.startedAt })
		.from(cronRuns)
		.where(and(eq(cronRuns.name, name), eq(cronRuns.status, 'ok')))
		.orderBy(desc(cronRuns.startedAt))
		.get();
	return ligne?.startedAt ?? null;
}

export function etatSysteme(): EtatSysteme {
	const maintenant = now();

	let vivant = true;
	try {
		sqlite.prepare('SELECT 1').get();
	} catch {
		vivant = false;
	}

	// « En saison » = des matchs sont proches. Sert a decider si l'absence de
	// snapshot ou de poll est anormale ou simplement l'ete.
	//
	// Les semaines de test sont exclues de tous les indicateurs qui suivent.
	// Une simulation posee un dimanche de juillet a des kickoffs a cinq minutes
	// et des cotes fraiches : sans ce filtre elle ferait croire qu'on est en
	// saison et masquerait un vrai snapshot manquant depuis trois semaines.
	const matchsProches = db
		.select({ n: sql<number>`count(*)` })
		.from(games)
		.innerJoin(weeks, eq(weeks.id, games.weekId))
		.where(
			and(
				isNull(weeks.testKind),
				gte(games.kickoffUtc, maintenant - 7 * JOUR),
				lte(games.kickoffUtc, maintenant + 14 * JOUR)
			)
		)
		.get();
	const enSaison = (matchsProches?.n ?? 0) > 0;

	const indicateurs: Indicateur[] = [];

	// --- Snapshot des cotes ---------------------------------------------------
	const snap = db
		.select({ capturedAt: oddsSnapshots.capturedAt })
		.from(oddsSnapshots)
		.innerJoin(games, eq(games.id, oddsSnapshots.gameId))
		.innerJoin(weeks, eq(weeks.id, games.weekId))
		.where(isNull(weeks.testKind))
		.orderBy(desc(oddsSnapshots.capturedAt))
		.get();
	const semaineOuverte = db
		.select({ label: weeks.label })
		.from(weeks)
		.where(and(isNull(weeks.testKind), eq(weeks.status, 'ouverte')))
		.orderBy(desc(weeks.snapshotAt))
		.get();

	const ageSnap = snap ? maintenant - snap.capturedAt : null;
	indicateurs.push({
		cle: 'snapshot',
		libelle: 'Dernier snapshot de cotes',
		gravite:
			snap === undefined
				? enSaison
					? 'probleme'
					: 'attention'
				: enSaison && ageSnap !== null && ageSnap > SEUIL_SNAPSHOT
					? 'probleme'
					: 'ok',
		horodatage: snap?.capturedAt ?? null,
		detail: semaineOuverte ? `semaine ouverte : ${semaineOuverte.label}` : 'aucune semaine ouverte'
	});

	// --- Poll des scores ------------------------------------------------------
	const dernierPoll = dernierSucces('results');
	const matchEnCours = db
		.select({ n: sql<number>`count(*)` })
		.from(games)
		.innerJoin(weeks, eq(weeks.id, games.weekId))
		.where(and(isNull(weeks.testKind), eq(games.status, 'in')))
		.get();
	const enCours = (matchEnCours?.n ?? 0) > 0;
	const agePoll = dernierPoll ? maintenant - dernierPoll : null;

	/**
	 * Le symptome, plutot que sa cause : un match dont le coup d'envoi est passe
	 * depuis longtemps mais qui est toujours « a venir » en base. Quelle que soit
	 * la raison — ESPN injoignable, tache qui ne tourne pas, semaine mal
	 * rattachee — c'est exactement ce que voient les joueurs : des resultats qui
	 * ne descendent pas.
	 *
	 * Sans ce controle, l'indicateur etait aveugle a cette panne : il ne pouvait
	 * passer au rouge qu'en voyant des matchs « en direct », or un poll qui
	 * n'aboutit jamais n'en marque aucun.
	 */
	const enRetard = db
		.select({ n: sql<number>`count(*)` })
		.from(games)
		.innerJoin(weeks, eq(weeks.id, games.weekId))
		.where(
			and(
				isNull(weeks.testKind),
				eq(games.status, 'scheduled'),
				eq(games.neutralized, 0),
				lte(games.kickoffUtc, maintenant - SEUIL_MATCH_FIGE),
				gte(games.kickoffUtc, maintenant - 7 * JOUR)
			)
		)
		.get();
	const figes = enRetard?.n ?? 0;

	indicateurs.push({
		cle: 'poll',
		libelle: 'Dernier poll des scores',
		gravite:
			figes > 0 || (enCours && (agePoll === null || agePoll > SEUIL_POLL))
				? 'probleme'
				: enSaison && agePoll !== null && agePoll > SEUIL_POLL
					? 'attention'
					: 'ok',
		horodatage: dernierPoll,
		detail:
			figes > 0
				? `${figes} match(s) commence(s) depuis plus d'une heure, toujours « a venir » en base`
				: enCours
					? 'des matchs sont en direct'
					: 'aucun match en direct'
	});

	// --- Source des donnees ---------------------------------------------------
	// Avec The Odds API, le quota est la ressource qui peut manquer : a zero, plus
	// aucun score ne descend jusqu'au mois suivant. Le montrer avant d'y arriver.
	if (oddsApiActive()) {
		const quota = dernierQuota();
		indicateurs.push({
			cle: 'source',
			libelle: 'Source des donnees',
			gravite:
				quota?.restants === null || quota?.restants === undefined
					? 'ok'
					: quota.restants < SEUIL_QUOTA_CRITIQUE
						? 'probleme'
						: quota.restants < SEUIL_QUOTA_BAS
							? 'attention'
							: 'ok',
			horodatage: quota?.releveLe ?? null,
			detail:
				quota?.restants === null || quota?.restants === undefined
					? 'The Odds API — quota inconnu, aucun appel encore'
					: `The Odds API — ${quota.restants} credit(s) restant(s) ce mois-ci`
		});
	} else {
		indicateurs.push({
			cle: 'source',
			libelle: 'Source des donnees',
			gravite: 'ok',
			horodatage: null,
			detail: 'ESPN (aucune cle ODDS_API_KEY)'
		});
	}

	// --- Sauvegarde -----------------------------------------------------------
	const fichier = derniereSauvegardeFichier();
	const cronSauvegarde = dernierSucces('backup');
	// On retient la plus recente des deux traces : le script de l'hote ne passe
	// pas par `cron_runs`, le cron interne n'ecrit pas dans `nocturne/`.
	const derniereSauvegarde =
		fichier.horodatage !== null && cronSauvegarde !== null
			? Math.max(fichier.horodatage, cronSauvegarde)
			: (fichier.horodatage ?? cronSauvegarde);
	const ageSauvegarde = derniereSauvegarde ? maintenant - derniereSauvegarde : null;

	// « Aucune sauvegarde » a plusieurs causes, et le detail doit dire laquelle
	// plutot que de renvoyer au nom de la variable : le repertoire n'existe pas,
	// il existe mais le processus ne peut pas y ecrire (uid 1000 contre un
	// `backup/` cree par root, le piege le plus frequent), ou il est simplement
	// encore vide parce que le cron de 04:30 n'est pas passe. Le chemin absolu
	// est affiche dans tous les cas : c'est lui qu'on va verifier au shell.
	const repertoire = backupDirStatus();
	const detailSauvegarde = fichier.nom
		? `dernier fichier : ${fichier.nom} (${repertoire.path})`
		: !repertoire.exists
			? `repertoire absent : ${repertoire.path}`
			: !repertoire.writable
				? `repertoire non inscriptible : ${repertoire.path} — le conteneur tourne en uid 1000`
				: `repertoire vide : ${repertoire.path}`;

	indicateurs.push({
		cle: 'sauvegarde',
		libelle: 'Derniere sauvegarde',
		gravite:
			derniereSauvegarde === null
				? 'probleme'
				: ageSauvegarde !== null && ageSauvegarde > SEUIL_SAUVEGARDE
					? 'probleme'
					: 'ok',
		horodatage: derniereSauvegarde,
		detail: detailSauvegarde
	});

	// --- Erreurs de taches ----------------------------------------------------
	// Une erreur n'est signalee que si la tache n'a pas reussi depuis : un
	// echec reseau ESPN rattrape au poll suivant n'a pas a rester affiche.
	const echecs = db
		.select()
		.from(cronRuns)
		.where(and(eq(cronRuns.status, 'error'), gte(cronRuns.startedAt, maintenant - 7 * JOUR)))
		.orderBy(desc(cronRuns.startedAt))
		.all();

	const erreursCron = echecs
		.filter((echec) => {
			const succesDepuis = dernierSucces(echec.name as TaskName);
			return succesDepuis === null || succesDepuis < echec.startedAt;
		})
		.map((echec) => ({
			name: echec.name,
			libelle: TASK_LABELS[echec.name as TaskName] ?? echec.name,
			startedAt: echec.startedAt,
			message: echec.message
		}));

	indicateurs.push({
		cle: 'taches',
		libelle: 'Taches planifiees',
		gravite: erreursCron.length > 0 ? 'probleme' : 'ok',
		horodatage: erreursCron[0]?.startedAt ?? null,
		detail:
			erreursCron.length === 0
				? 'aucun echec non rattrape sur 7 jours'
				: `${erreursCron.length} echec(s) non rattrape(s)`
	});

	// --- Ordonnanceur ---------------------------------------------------------
	const cronActif = process.env.CRON_ENABLED !== '0';
	indicateurs.push({
		cle: 'ordonnanceur',
		libelle: 'Ordonnanceur',
		gravite: cronActif ? 'ok' : enSaison ? 'probleme' : 'attention',
		horodatage: null,
		detail: cronActif ? 'actif' : 'desactive (CRON_ENABLED=0)'
	});

	const gravite = indicateurs.reduce<Gravite>((acc, i) => pire(acc, i.gravite), 'ok');

	return { vivant, gravite, enSaison, horodatage: maintenant, indicateurs, erreursCron };
}
