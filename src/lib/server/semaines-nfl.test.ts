import { describe, expect, it } from 'vitest';
import { debutSaison, semaineNfl, SUPER_BOWL } from './semaines-nfl';

/** Secondes UTC d'une date ISO. */
const t = (iso: string) => Math.floor(Date.parse(iso) / 1000);

/**
 * Dates reelles de la saison 2026, relevees sur le calendrier ESPN. La
 * fonction a ete verifiee une fois contre les 285 matchs de la saison sans un
 * ecart ; ces cas en gardent les bornes.
 */
describe('semaineNfl', () => {
	it('fait commencer la saison le jeudi qui suit Labor Day', () => {
		// Labor Day 2026 : lundi 7 septembre. Ouverture : jeudi 10.
		expect(new Date(debutSaison(2026) * 1000).toISOString()).toBe('2026-09-08T12:00:00.000Z');
		// Labor Day 2027 : lundi 6 septembre.
		expect(new Date(debutSaison(2027) * 1000).toISOString()).toBe('2027-09-07T12:00:00.000Z');
	});

	it('range le match d\'ouverture en semaine 1', () => {
		expect(semaineNfl(t('2026-09-11T00:20:00Z'), 2026)).toEqual({ seasontype: 2, week: 1 });
	});

	it('garde le Monday Night Football dans sa semaine, bien qu\'il soit mardi en UTC', () => {
		expect(semaineNfl(t('2026-09-15T00:15:00Z'), 2026)).toEqual({ seasontype: 2, week: 1 });
		expect(semaineNfl(t('2026-09-18T00:15:00Z'), 2026)).toEqual({ seasontype: 2, week: 2 });
	});

	it('retrouve la semaine 13, celle de la panne de decembre 2026', () => {
		expect(semaineNfl(t('2026-12-06T18:00:00Z'), 2026)).toEqual({ seasontype: 2, week: 13 });
	});

	it('finit la saison reguliere en semaine 18', () => {
		expect(semaineNfl(t('2027-01-10T18:00:00Z'), 2026)).toEqual({ seasontype: 2, week: 18 });
	});

	it('numerote les playoffs comme le jeu', () => {
		expect(semaineNfl(t('2027-01-16T21:30:00Z'), 2026)).toEqual({ seasontype: 3, week: 1 });
		expect(semaineNfl(t('2027-01-23T21:30:00Z'), 2026)).toEqual({ seasontype: 3, week: 2 });
		expect(semaineNfl(t('2027-01-31T20:00:00Z'), 2026)).toEqual({ seasontype: 3, week: 3 });
	});

	it('reconnait le Super Bowl, une ou deux semaines apres les finales', () => {
		// 2026-27 : deux semaines d'ecart (verifie sur ESPN, qui le numerote 4).
		expect(semaineNfl(t('2027-02-14T23:30:00Z'), 2026)).toEqual({ seasontype: 3, week: SUPER_BOWL });
		// Une seule semaine d'ecart : meme resultat.
		expect(semaineNfl(t('2027-02-07T23:30:00Z'), 2026)).toEqual({ seasontype: 3, week: SUPER_BOWL });
	});

	it('ne range rien hors saison', () => {
		expect(semaineNfl(t('2026-08-20T23:00:00Z'), 2026)).toBeNull(); // presaison
		expect(semaineNfl(t('2027-03-01T12:00:00Z'), 2026)).toBeNull(); // intersaison
	});
});
