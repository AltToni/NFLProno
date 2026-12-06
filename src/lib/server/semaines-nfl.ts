/**
 * Semaine NFL d'un coup d'envoi, deduite de la seule date.
 *
 * Les fournisseurs de donnees autres qu'ESPN ne connaissent pas les semaines :
 * ils listent des matchs et leur heure. Or tout le jeu est range par semaine.
 * La NFL suit un calendrier fixe qui permet de les reconstituer :
 *
 *  - la semaine 1 commence le **jeudi qui suit Labor Day** (premier lundi de
 *    septembre) ;
 *  - une semaine court du mardi au lundi suivant (le Monday Night Football se
 *    joue apres minuit UTC, donc un mardi en UTC) ;
 *  - 18 semaines de saison reguliere, puis les playoffs, numerotes comme chez
 *    ESPN : 1 Wild Card, 2 Divisional, 3 finales de conference, 4 semaine du
 *    Pro Bowl (sans match du jeu), 5 Super Bowl.
 *
 * Module pur : aucune base, aucun reseau.
 */

import { SEASONTYPE_PLAYOFFS, SEASONTYPE_REGULAR } from '$lib/nfl';

const JOUR = 24 * 3600;
const SEMAINE = 7 * JOUR;

/** Saison reguliere : 18 semaines depuis 2021. */
export const SEMAINES_REGULIERES = 18;

/** Wild Card, Divisional, Conference, Pro Bowl, Super Bowl. */
export const SEMAINES_PLAYOFFS = 5;

/**
 * Debut de la semaine 1 de la saison `annee` : le mardi qui precede le jeudi
 * d'ouverture, a 12:00 UTC.
 *
 * Midi UTC et pas minuit : le Monday Night Football de la semaine precedente
 * finit vers 04:00 UTC le mardi, et aucun match ne se joue un mardi matin.
 * La frontiere tombe donc toujours dans le creux.
 */
export function debutSaison(annee: number): number {
	// Premier lundi de septembre.
	const premierSeptembre = new Date(Date.UTC(annee, 8, 1));
	const decalage = (8 - premierSeptembre.getUTCDay()) % 7; // 1 = lundi
	const laborDay = Date.UTC(annee, 8, 1 + decalage);
	// Le jeudi d'ouverture est Labor Day + 3 jours ; le mardi qui le precede,
	// Labor Day + 1.
	return Math.floor(laborDay / 1000) + JOUR + 12 * 3600;
}

export interface SemaineNfl {
	seasontype: number;
	week: number;
}

/**
 * La semaine d'un coup d'envoi pour la saison `annee`, ou `null` hors saison
 * reguliere et playoffs (presaison, intersaison).
 */
export function semaineNfl(kickoffUtc: number, annee: number): SemaineNfl | null {
	const rang = Math.floor((kickoffUtc - debutSaison(annee)) / SEMAINE) + 1;
	if (rang < 1) return null;
	if (rang <= SEMAINES_REGULIERES) return { seasontype: SEASONTYPE_REGULAR, week: rang };
	const tour = rang - SEMAINES_REGULIERES;
	if (tour <= 3) return { seasontype: SEASONTYPE_PLAYOFFS, week: tour };
	/*
	 * Le Super Bowl se joue une ou deux semaines apres les finales de
	 * conference selon les annees (deux en 2026-27, verifie sur le calendrier
	 * ESPN). Tout match qui suit les finales est donc le Super Bowl, range en
	 * semaine 5 : c'est le numero auquel le jeu attache le libelle « Super Bowl »
	 * et le multiplicateur x3 (cf. PLAYOFF_LABELS, playoffMultiplier).
	 */
	if (tour <= SEMAINES_PLAYOFFS) return { seasontype: SEASONTYPE_PLAYOFFS, week: SUPER_BOWL };
	return null;
}

/** Numero de semaine du Super Bowl dans le jeu (cf. `PLAYOFF_LABELS`). */
export const SUPER_BOWL = 5;
