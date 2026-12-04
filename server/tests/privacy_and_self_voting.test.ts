import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { Server } from 'socket.io';
import { io as ClientSocket, Socket as ClientSocketType } from 'socket.io-client';
import { createTestContext } from './setup.js';
import { initDatabase } from '../src/db/database.js';
import { RoomRepo } from '../src/db/repositories/roomRepo.js';
import { PlayerRepo } from '../src/db/repositories/playerRepo.js';
import { SongRepo } from '../src/db/repositories/songRepo.js';
import { GameRepo } from '../src/db/repositories/gameRepo.js';
import { RoomService } from '../src/services/roomService.js';
import { SongService } from '../src/services/songService.js';
import { GameService } from '../src/services/gameService.js';
import { setupSocketHandlers } from '../src/socket/socketHandler.js';

describe('TuneGuessr Privacy Display, Self-Voting & External Link', () => {
  let ctx: ReturnType<typeof createTestContext>;

  beforeEach(() => {
    ctx = createTestContext('test-privacy-voting-uploads');
  });

  afterEach(() => {
    ctx.cleanup();
  });

  it('hides uploader identity from all players during playing, discussing, and voting phases while flagging is_my_song privately', () => {
    const { room, host, sessionToken: hostToken } = ctx.roomService.createRoom('Anil', 30, 3);
    const p2 = ctx.roomService.joinRoom(room.code, 'Bob');
    const p3 = ctx.roomService.joinRoom(room.code, 'Charlie');

    const s1 = ctx.songService.saveSongFile(hostToken, Buffer.from('mp3'), 'anil_track.mp3', 'audio/mpeg', 30);
    ctx.songService.saveSongFile(p2.sessionToken, Buffer.from('mp3'), 'bob_track.mp3', 'audio/mpeg', 30);
    ctx.songService.saveSongFile(p3.sessionToken, Buffer.from('mp3'), 'charlie_track.mp3', 'audio/mpeg', 30);

    ctx.gameService.startGame(hostToken);
    const round = ctx.gameRepo.getCurrentRound(room.code)!;
    // Force round to use Anil's song
    ctx.db.prepare('UPDATE rounds SET song_id = ? WHERE id = ?').run(s1.id, round.id);

    const checkRoundPrivacy = (expectedPhase: string) => {
      const anilState = ctx.gameService.getGameStateForPlayer(hostToken)!;
      const bobState = ctx.gameService.getGameStateForPlayer(p2.sessionToken)!;
      const charlieState = ctx.gameService.getGameStateForPlayer(p3.sessionToken)!;

      for (const state of [anilState, bobState, charlieState]) {
        expect(state.phase).toBe(expectedPhase);
        expect(state.current_song?.uploader_id).toBeUndefined();
        expect(state.current_song?.uploader_nickname).toBeUndefined();
        expect(state.round_result).toBeNull();
      }

      // Uploader gets is_my_song = true ("Your music is playing")
      expect(anilState.is_my_song).toBe(true);
      // Other players get is_my_song = false ("Music is playing")
      expect(bobState.is_my_song).toBe(false);
      expect(charlieState.is_my_song).toBe(false);
    };

    checkRoundPrivacy('playing');

    ctx.gameService.transitionToDiscussion(room.code, round.id);
    checkRoundPrivacy('discussing');

    ctx.gameService.transitionToVoting(room.code, round.id);
    checkRoundPrivacy('voting');

    // Verify reveal stage restores full uploader info
    ctx.gameService.revealRound(room.code, round.id);
    const revealedState = ctx.gameService.getGameStateForPlayer(p2.sessionToken)!;
    expect(revealedState.phase).toBe('revealed');
    expect(revealedState.round_result?.uploader_id).toBe(host.id);
    expect(revealedState.round_result?.uploader_nickname).toBe('Anil');
    expect(revealedState.round_result?.song_title).toBe('anil track');
  });

  it('allows uploader and all other eligible players to vote, scores correctly, and prevents duplicate votes', () => {
    const { room, host, sessionToken: hostToken } = ctx.roomService.createRoom('PlayerA', 30, 3);
    const pB = ctx.roomService.joinRoom(room.code, 'PlayerB');
    const pC = ctx.roomService.joinRoom(room.code, 'PlayerC');
    const pD = ctx.roomService.joinRoom(room.code, 'PlayerD');

    const songA = ctx.songService.saveSongFile(hostToken, Buffer.from('mp3'), 'trackA.mp3', 'audio/mpeg', 30);
    ctx.songService.saveSongFile(pB.sessionToken, Buffer.from('mp3'), 'trackB.mp3', 'audio/mpeg', 30);
    ctx.songService.saveSongFile(pC.sessionToken, Buffer.from('mp3'), 'trackC.mp3', 'audio/mpeg', 30);

    ctx.gameService.startGame(hostToken);
    const round = ctx.gameRepo.getCurrentRound(room.code)!;
    ctx.db.prepare('UPDATE rounds SET song_id = ? WHERE id = ?').run(songA.id, round.id);

    ctx.gameService.transitionToDiscussion(room.code, round.id);
    ctx.gameService.transitionToVoting(room.code, round.id);

    // All 4 connected players are eligible voters
    const initialState = ctx.gameService.getGameStateForPlayer(hostToken)!;
    expect(initialState.total_eligible_voters).toBe(4);

    // Uploader PlayerA votes for themselves (their own submitted song)
    const voteA = ctx.gameService.submitVote(hostToken, round.id, host.id);
    expect(voteA.success).toBe(true);

    // Duplicate vote from PlayerA is rejected
    const dupVoteA = ctx.gameService.submitVote(hostToken, round.id, pB.player.id);
    expect(dupVoteA.success).toBe(false);
    expect(dupVoteA.error).toMatch(/already voted/i);

    // PlayerB votes correctly for PlayerA
    expect(ctx.gameService.submitVote(pB.sessionToken, round.id, host.id).success).toBe(true);
    // PlayerC votes incorrectly for PlayerB
    expect(ctx.gameService.submitVote(pC.sessionToken, round.id, pB.player.id).success).toBe(true);

    // Round should still be in voting until the 4th player votes
    expect(ctx.gameRepo.getRoundById(round.id)?.phase).toBe('voting');

    // PlayerD votes correctly for PlayerA -> triggers early reveal!
    expect(ctx.gameService.submitVote(pD.sessionToken, round.id, host.id).success).toBe(true);
    expect(ctx.gameRepo.getRoundById(round.id)?.phase).toBe('revealed');

    // Verify scores & reveal details
    const revealedB = ctx.gameService.getGameStateForPlayer(pB.sessionToken)!;
    expect(revealedB.round_result?.uploader_nickname).toBe('PlayerA');
    expect(revealedB.round_result?.votes.length).toBe(4);

    expect(ctx.playerRepo.getPlayerById(host.id)?.score).toBe(1);
    expect(ctx.playerRepo.getPlayerById(pB.player.id)?.score).toBe(1);
    expect(ctx.playerRepo.getPlayerById(pC.player.id)?.score).toBe(0);
    expect(ctx.playerRepo.getPlayerById(pD.player.id)?.score).toBe(1);
  });

  it('synchronizes multiplayer privacy state and self-voting across Socket.IO clients', async () => {
    const db = initDatabase(':memory:');
    const uploadsDir = path.resolve(process.cwd(), 'test-socket-privacy-uploads');
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

    const roomRepo = new RoomRepo(db);
    const playerRepo = new PlayerRepo(db);
    const songRepo = new SongRepo(db);
    const gameRepo = new GameRepo(db);

    const roomService = new RoomService(roomRepo, playerRepo);
    const songService = new SongService(songRepo, playerRepo, roomRepo, uploadsDir);
    const gameService = new GameService(roomRepo, playerRepo, songRepo, gameRepo);

    const server = http.createServer();
    const ioServer = new Server(server, { cors: { origin: '*' } });
    setupSocketHandlers(ioServer, roomService, songService, gameService);

    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const port = (server.address() as any).port;

    const { room, host, sessionToken: tokenA } = roomService.createRoom('PlayerA', 30, 3);
    const pB = roomService.joinRoom(room.code, 'PlayerB');
    const pC = roomService.joinRoom(room.code, 'PlayerC');

    const songA = songService.saveSongFile(tokenA, Buffer.from('mp3'), 'a.mp3', 'audio/mpeg', 30);
    songService.saveSongFile(pB.sessionToken, Buffer.from('mp3'), 'b.mp3', 'audio/mpeg', 30);
    songService.saveSongFile(pC.sessionToken, Buffer.from('mp3'), 'c.mp3', 'audio/mpeg', 30);

    const connectClient = (token: string): Promise<ClientSocketType> =>
      new Promise((resolve) => {
        const sock = ClientSocket(`http://localhost:${port}`, { transports: ['websocket'] });
        sock.on('connect', () => {
          sock.emit('room:join', { sessionToken: token, roomCode: room.code });
        });
        sock.on('room:joined', () => resolve(sock));
      });

    const [sockA, sockB, sockC] = await Promise.all([
      connectClient(tokenA),
      connectClient(pB.sessionToken),
      connectClient(pC.sessionToken)
    ]);

    try {
      const waitForPhase = (sock: ClientSocketType, phase: string): Promise<any> =>
        new Promise((resolve) => {
          const handler = (state: any) => {
            if (state.phase === phase) {
              sock.off('game:state', handler);
              resolve(state);
            }
          };
          sock.on('game:state', handler);
        });

      const playingPromises = Promise.all([
        waitForPhase(sockA, 'playing'),
        waitForPhase(sockB, 'playing'),
        waitForPhase(sockC, 'playing')
      ]);

      gameService.startGame(tokenA);
      const round = gameRepo.getCurrentRound(room.code)!;
      db.prepare('UPDATE rounds SET song_id = ? WHERE id = ?').run(songA.id, round.id);
      await playingPromises;

      // Verify state for each connected player via gameService
      const sA = gameService.getGameStateForPlayer(tokenA)!;
      const sB = gameService.getGameStateForPlayer(pB.sessionToken)!;
      const sC = gameService.getGameStateForPlayer(pC.sessionToken)!;
      expect(sA.is_my_song).toBe(true);
      expect(sB.is_my_song).toBe(false);
      expect(sC.is_my_song).toBe(false);
      expect(sB.current_song?.uploader_nickname).toBeUndefined();

      // Transition to voting and wait for all sockets
      const votingPromises = Promise.all([
        waitForPhase(sockA, 'voting'),
        waitForPhase(sockB, 'voting'),
        waitForPhase(sockC, 'voting')
      ]);
      gameService.transitionToDiscussion(room.code, round.id);
      gameService.transitionToVoting(room.code, round.id);
      const [vStateA, vStateB, vStateC] = await votingPromises;

      expect(vStateA.total_eligible_voters).toBe(3);
      expect(vStateB.total_eligible_voters).toBe(3);
      expect(vStateC.total_eligible_voters).toBe(3);

      // All 3 players including uploader vote over Socket.IO -> triggers revealed state for everyone
      const revealPromises = Promise.all([
        waitForPhase(sockA, 'revealed'),
        waitForPhase(sockB, 'revealed'),
        waitForPhase(sockC, 'revealed')
      ]);

      sockA.emit('game:vote', { roundId: round.id, votedPlayerId: host.id });
      sockB.emit('game:vote', { roundId: round.id, votedPlayerId: host.id });
      sockC.emit('game:vote', { roundId: round.id, votedPlayerId: pB.player.id });

      const [rA, rB, rC] = await revealPromises;
      for (const r of [rA, rB, rC]) {
        expect(r.round_result.uploader_nickname).toBe('PlayerA');
        expect(r.round_result.votes.length).toBe(3);
      }
    } finally {
      sockA.disconnect();
      sockB.disconnect();
      sockC.disconnect();
      ioServer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      if (fs.existsSync(uploadsDir)) {
        fs.rmSync(uploadsDir, { recursive: true, force: true });
      }
    }
  });

  it('verifies frontend components implement the external ytmp3.nz link, privacy display, and unrestricted voting', () => {
    const clientComponentsDir = path.resolve(process.cwd(), 'client', 'src', 'components');
    const addSongModal = fs.readFileSync(path.join(clientComponentsDir, 'AddSongModal.tsx'), 'utf-8');
    const audioPlayer = fs.readFileSync(path.join(clientComponentsDir, 'AudioPlayer.tsx'), 'utf-8');
    const gameScreen = fs.readFileSync(path.join(clientComponentsDir, 'GameScreen.tsx'), 'utf-8');
    const votingControls = fs.readFileSync(path.join(clientComponentsDir, 'VotingControls.tsx'), 'utf-8');

    // 1. External link updated to https://ytmp3.nz/ in Download Video section with new-tab attrs and authorization reminder
    expect(addSongModal).toContain('href="https://ytmp3.nz/"');
    expect(addSongModal).toContain('target="_blank"');
    expect(addSongModal).toContain('rel="noopener noreferrer"');
    expect(addSongModal).toContain('Open Video Tool');
    expect(addSongModal).not.toContain('melamrahul.github.io/yt-ai');
    expect(addSongModal).toMatch(/own or are authorized to use/i);

    // 2. Currently playing privacy display
    expect(audioPlayer).toContain("'Your music is playing'");
    expect(audioPlayer).toContain("'Music is playing'");
    expect(gameScreen).toContain("'Your music is playing'");
    expect(gameScreen).toContain("'Music is playing'");

    // 3. VotingControls allows uploader & self voting in Who Added This Song mode
    expect(votingControls).not.toContain('if (hasVoted || isMySong)');
    expect(votingControls).not.toContain('disabled={hasVoted || isSelf}');
    expect(votingControls).toContain('disabled={hasVoted}');
    expect(votingControls).toContain('{isGuessMode && isMySong ? (');
  });
});
