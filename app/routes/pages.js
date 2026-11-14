import { Router } from 'express';
import {
  renderImportPage,
  renderMatchDetailPage,
  renderMatchImportPage,
  renderMatchesListPage,
  renderPlayerDetailPage,
  renderPlayerDeletePage,
  renderPlayerEditPage,
  renderPlayersListPage,
  renderTeamBuilderPage,
} from '../views/pages.js';
import { validateEntry } from '../../core/validation.js';
import { externalStatsHistory } from '../../core/external-stats.js';
import { getMatch, listMatches } from '../../core/match-service.js';
import {
  deletePlayer,
  editPlayerProfile,
  getDisplayProfile,
  listPlayers,
  playerDeleteSummary,
} from '../../core/player-service.js';

function playerId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function createPagesRouter(db) {
  const router = Router();

  router.get('/', (_req, res) => {
    res.redirect('/players/import');
  });

  router.get('/players/import', (_req, res) => {
    res.type('html').send(renderImportPage());
  });

  router.get('/matches/import', (_req, res) => {
    res.type('html').send(renderMatchImportPage());
  });

  router.get('/matches', (_req, res) => {
    res.type('html').send(renderMatchesListPage(listMatches(db)));
  });

  router.get('/players', (_req, res) => {
    const players = listPlayers(db).map((player) => ({
      ...player,
      ...getDisplayProfile(db, player),
    }));
    res.type('html').send(renderPlayersListPage(players));
  });

  router.get('/teams', (_req, res) => {
    const players = listPlayers(db).map((player) => {
      const profile = getDisplayProfile(db, player);
      return {
        ...player,
        externalStats: profile?.externalStats ?? null,
        unitexRating: profile?.unitexRating ?? null,
      };
    });
    res.type('html').send(renderTeamBuilderPage(players));
  });

  router.get('/players/:id', (req, res) => {
    const id = playerId(req.params.id);
    if (!id) {
      res.status(404).type('html').send(
        renderPlayerDetailPage(null, [])
      );
      return;
    }
    const profile = getDisplayProfile(db, id);
    if (!profile) {
      res.status(404).type('html').send(renderPlayerDetailPage(null, []));
      return;
    }
    res.type('html').send(renderPlayerDetailPage(profile, externalStatsHistory(db, id)));
  });

  router.get('/matches/:id', (req, res) => {
    const match = getMatch(db, req.params.id);
    if (!match) {
      res.status(404).type('html').send(renderMatchDetailPage(null));
      return;
    }
    res.type('html').send(renderMatchDetailPage(match));
  });

  router.get('/players/:id/edit', (req, res) => {
    const profile = getDisplayProfile(db, playerId(req.params.id));
    if (!profile) {
      res.status(404).type('html').send(renderPlayerEditPage(null));
      return;
    }
    res.type('html').send(renderPlayerEditPage(profile));
  });

  router.post('/players/:id/edit', (req, res) => {
    const id = playerId(req.params.id);
    const profile = getDisplayProfile(db, id);
    if (!profile) {
      res.status(404).type('html').send(renderPlayerEditPage(null));
      return;
    }
    const validated = validateEntry(req.body ?? {});
    if (!validated.ok) {
      res
        .status(400)
        .type('html')
        .send(renderPlayerEditPage(profile, validated.errors.map((e) => e.message), req.body));
      return;
    }
    try {
      editPlayerProfile(db, id, validated);
      res.redirect(`/players/${id}`);
    } catch (error) {
      res
        .status(400)
        .type('html')
        .send(renderPlayerEditPage(profile, [error.message], req.body));
    }
  });

  router.get('/players/:id/delete', (req, res) => {
    const summary = playerDeleteSummary(db, playerId(req.params.id));
    if (!summary) {
      res.status(404).type('html').send(renderPlayerDeletePage(null));
      return;
    }
    res.type('html').send(renderPlayerDeletePage(summary));
  });

  router.post('/players/:id/delete', (req, res) => {
    const id = playerId(req.params.id);
    if (!id || !deletePlayer(db, id)) {
      res.status(404).type('html').send(renderPlayerDeletePage(null));
      return;
    }
    res.redirect('/players');
  });

  return router;
}
