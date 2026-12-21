/**
 * Numéro de version de Memoria : le SEUL endroit du code où il est écrit.
 *
 * La CLI (`memoria --version`), le daemon (`/v1/health`, `/v1/admin/version`),
 * le serveur MCP (poignée de main avec l'agent), le client Codex et la mise à
 * jour le lisent ici. Avant, six constantes recopiées à la main affichaient
 * « 0.1.0 » partout, sans rapport avec les versions publiées : un utilisateur ne
 * pouvait pas savoir ce qu'il faisait tourner.
 *
 * Les manifestes (package.json des paquets, package-lock.json, app de bureau
 * tauri.conf.json, Cargo.toml et Cargo.lock) doivent porter leur propre numéro,
 * parce que npm et Cargo l'exigent. Un test vérifie qu'ils concordent tous avec
 * celui-ci (packages/core/test/version.test.ts) : changer de version, c'est
 * changer ce fichier puis les manifestes, et le test dit ce qui manque.
 */
export const MEMORIA_VERSION = '5.0.0'
