import { Command } from '@oclif/core';
import { groupConfig, json, readConfig } from '../../services/config-service.js';
export default class ConfigShow extends Command {
  static override description = 'Show effective configuration (environment overrides saved values)';
  async run() {
    this.log(json(groupConfig(await readConfig())));
  }
}
