/*
 * Created with @iobroker/create-adapter v2.1.1
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
import * as utils from '@iobroker/adapter-core';
import axios, { AxiosInstance } from 'axios';
import crypto from 'crypto';
import https from 'https';

import Json2iob from 'json2iob';
import { TAPOCamera } from './lib/utils/camera/tapoCamera';
import L510E from './lib/utils/l510e';
import L520E from './lib/utils/l520e';
import L530 from './lib/utils/l530';
import P100 from './lib/utils/p100';
import P110 from './lib/utils/p110';
import D100C from './lib/utils/d100c';
import { discoverDevice } from './lib/utils/udpDiscovery';
import { DoorbellMonitor } from './lib/utils/camera/doorbellMonitor';
import { normalizeFaceEvents, FaceEvent } from './lib/utils/camera/faceEvents';
class Tapo extends utils.Adapter {
  private devices: { [key: string]: any };
  private deviceObjects: { [key: string]: any };
  private json2iob: Json2iob;
  private secret: Buffer;
  private requestClient: AxiosInstance;
  updateInterval: any = null;
  reLoginTimeout: any = null;
  refreshTokenTimeout: any = null;
  session: any = {};
  refreshTimeout: any;
  refreshTokenInterval: any;
  private firstStart: boolean = true;
  private lastBatteryDeviceUpdateTimestamp: number = 0;

  termId: any;
  public constructor(options: Partial<utils.AdapterOptions> = {}) {
    super({
      ...options,
      name: 'tapo',
    });
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));
    this.on('message', this.onVideoMessage.bind(this));
    this.devices = {};
    this.deviceObjects = {};
    this.json2iob = new Json2iob(this);
    this.requestClient = axios.create({
      httpsAgent: new https.Agent({
        rejectUnauthorized: false,
        secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT,
      }),
    });
    this.secret = Buffer.from([
      54, 101, 100, 55, 100, 57, 55, 102, 51, 101, 55, 51, 52, 54, 55, 102, 56, 97, 53, 98, 97, 98, 57, 48, 98, 53, 55, 55, 98, 97, 52, 99,
    ]);
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  private async onReady(): Promise<void> {
    await this.cleanupLegacyVideos().catch(error=>this.log.warn('Legacy video cleanup: '+String(error)));
    this.setState('info.connection', false, true);
    if (this.config.interval < 0.5) {
      this.log.info('Set interval to minimum 0.5');
      this.config.interval = 0.5;
    }
    if (!this.config.username || !this.config.password) {
      this.log.error('Please set username and password in the instance settings');
      return;
    }
    this.config.username = this.config.username.toLowerCase();

    this.updateInterval = null;
    this.reLoginTimeout = null;
    this.refreshTokenTimeout = null;
    this.session = {};
    this.subscribeStates('*');

    const termIdState = await this.getStateAsync('termId');
    if (termIdState && termIdState.val) {
      this.termId = termIdState.val;
    } else {
      await this.setObjectNotExistsAsync('termId', {
        type: 'state',
        common: {
          name: 'Terminal ID',
          write: false,
          read: true,
          type: 'string',
          role: 'text',
        },
        native: {},
      });
      this.termId = crypto.randomUUID();
      await this.setStateAsync('termId', this.termId, true);
    }

    this.log.info('Login tp TAPO App');
    await this.login();
    if (this.session.token) {
      await this.getDeviceList();
    } else {
      this.log.warn('Login failed using cached device list');
      const deviceListState = await this.getStateAsync('deviceList');
      if (deviceListState && deviceListState.val) {
        this.log.info('Use cached device list');
        this.devices = JSON.parse(deviceListState.val as string);
        for (const id in this.devices) {
          if (this.devices[id].ip) {
            const initResult = await this.initDevice(id)
              .then(() => {
                this.log.info(`Initialized ${id}`);
              })
              .catch((e) => {
                this.log.error(e?.message || e || 'initDevice failed');
              });
            this.log.debug(`initResult ${id} ${JSON.stringify(initResult)}`);
          }
        }
      }
    }

    this.log.info('Wait for connections for non camera devices');
    await this.sleep(10000);
    this.log.info('Start first Update');
    this.updateDevices();
    this.firstStart = false;
    this.updateInterval = setInterval(async () => {
      this.updateDevices();
    }, this.config.interval * 1000);
  }
  async login(): Promise<void> {
    let body = JSON.stringify({
      appVersion: '2.8.21',
      refreshTokenNeeded: true,
      platform: 'iOS 14.8',
      cloudPassword: this.config.password,
      terminalUUID: this.termId,
      cloudUserName: this.config.username,
      terminalName: 'ioBroker',
      terminalMeta: '3',
      appType: 'TP-Link_Tapo_iOS',
    });
    let path = 'api/v2/account/login';
    const mfaIdState = await this.getStateAsync('mfaId');
    if (mfaIdState && mfaIdState.val) {
      if (!this.config.mfa) {
        this.log.error('Please set mfa in the instance settings');
        return;
      }

      body = JSON.stringify({
        cloudUserName: this.config.username,
        MFAProcessId: mfaIdState.val,
        appType: 'TP-Link_Tapo_iOS',
        MFAType: 2,
        code: this.config.mfa,
        terminalBindEnabled: true,
      });
      path = 'api/v2/account/checkMFACodeAndLogin';
      await this.setStateAsync('mfaId', '', true);
    }
    const md5 = crypto.createHash('md5').update(body).digest('base64');
    this.log.debug(md5);
    const content = md5 + '\n9999999999\nfee66616-58dd-4bcb-be79-fe092d800a21\n/' + path;
    const signature = crypto.createHmac('sha1', this.secret).update(content).digest('hex');
    await this.requestClient({
      method: 'post',
      url:
        'https://n-wap-gw.tplinkcloud.com/' +
        path +
        '?termID=' +
        this.termId +
        '&appVer=2.8.21&locale=de_DE&appName=TP-Link_Tapo_iOS&netType=wifi&model=iPhone10%2C5&termName=iPhone&termMeta=3&brand=TPLINK&ospf=iOS%2014.8',
      headers: {
        'Content-Type': 'application/json;UTF-8',
        Accept: '*/*',
        'User-Agent': 'Tapo/2.8.21 (iPhone; iOS 14.8; Scale/3.00)',
        'Accept-Language': 'de-DE;q=1, uk-DE;q=0.9, en-DE;q=0.8',
        'X-Authorization':
          'Timestamp=9999999999, Nonce=fee66616-58dd-4bcb-be79-fe092d800a21, AccessKey=4d11b6b9d5ea4d19a829adbb9714b057, Signature=' +
          signature,
      },
      data: body,
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        if (res.data.error_code) {
          this.log.error(JSON.stringify(res.data));
          return;
        }
        if (res.data.result?.MFAProcessId) {
          this.log.info('Found MFA Process please enter MFA in the instance settings');
          await this.setObjectNotExistsAsync('mfaId', {
            type: 'state',
            common: {
              name: 'MFA Id',
              write: false,
              read: true,
              type: 'string',
              role: 'text',
            },
            native: {},
          });
          await this.setStateAsync('mfaId', res.data.result?.MFAProcessId, true);

          const body = JSON.stringify({
            cloudPassword: this.config.password,
            locale: 'de_DE',
            terminalUUID: this.termId,
            cloudUserName: this.config.username,
            appType: 'TP-Link_Tapo_iOS',
          });

          const path = 'api/v2/account/getEmailVC4TerminalMFA';

          const md5 = crypto.createHash('md5').update(body).digest('base64');
          this.log.debug(md5);
          const content = md5 + '\n9999999999\nfee66616-58dd-4bcb-be79-fe092d800a21\n/' + path;
          const signature = crypto.createHmac('sha1', this.secret).update(content).digest('hex');
          await this.requestClient({
            method: 'post',
            url:
              'https://n-wap-gw.tplinkcloud.com/' +
              path +
              '?termID=' +
              this.termId +
              '&appVer=2.8.21&locale=de_DE&appName=TP-Link_Tapo_iOS&netType=wifi&model=iPhone10%2C5&termName=iPhone&termMeta=3&brand=TPLINK&ospf=iOS%2014.8',
            headers: {
              'Content-Type': 'application/json;UTF-8',
              Accept: '*/*',
              'User-Agent': 'Tapo/2.8.21 (iPhone; iOS 14.8; Scale/3.00)',
              'Accept-Language': 'de-DE;q=1, uk-DE;q=0.9, en-DE;q=0.8',
              'X-Authorization':
                'Timestamp=9999999999, Nonce=fee66616-58dd-4bcb-be79-fe092d800a21, AccessKey=4d11b6b9d5ea4d19a829adbb9714b057, Signature=' +
                signature,
            },
            data: body,
          })
            .then(async (res) => {
              this.log.debug(JSON.stringify(res.data));
              if (res.data.error_code) {
                this.log.error(JSON.stringify(res.data));
                return;
              }
            })
            .catch((error) => {
              this.log.error(error);
              error.response && this.log.error(JSON.stringify(error.response.data));
            });
          return;
        }

        if (!res.data.result || !res.data.result.token) {
          this.log.error('Login failed');
          this.log.error(JSON.stringify(res.data));
          return;
        }
        this.session = res.data.result;
        if (this.session.token) {
          this.log.info('Login succesfull');
          this.setState('info.connection', true, true);
        }
        return;
      })
      .catch((error) => {
        this.log.error(error);
        error.response && this.log.error(JSON.stringify(error.response.data));
      });
  }

  async getDeviceList(): Promise<void> {
    const body =
      '{"index":0,"deviceTypeList":["SMART.TAPOBULB","SMART.TAPOPLUG","SMART.IPCAMERA","SMART.TAPOHUB","SMART.KASAHUB","SMART.TAPOSENSOR","SMART.TAPOSWITCH","SMART.TAPODOORBELL","SMART.TAPOCHIME","SMART.TAPOLOCK","SMART.TAPOROBOVAC","SMART.TAPONVR"],"limit":30}';
    const md5 = crypto.createHash('md5').update(body).digest('base64');
    this.log.debug(md5);
    const content = md5 + '\n9999999999\nfee66616-58dd-4bcb-be79-fe092d800a21\n/api/v2/common/getDeviceListByPage';
    const signature = crypto.createHmac('sha1', this.secret).update(content).digest('hex');
    await this.requestClient({
      method: 'post',
      url: `https://n-euw1-wap-gw.tplinkcloud.com/api/v2/common/getDeviceListByPage?token=${this.session.token}&termID=${this.termId}&appVer=2.8.21&locale=de_DE&appName=TP-Link_Tapo_iOS&netType=wifi&model=iPhone10%2C5&termName=iPhone&termMeta=3&brand=TPLINK&ospf=iOS%2014.8`,
      headers: {
        'Content-Type': 'application/json;UTF-8',
        'Content-MD5': md5,
        Accept: '*/*',
        'User-Agent': 'Tapo/2.8.21 (iPhone; iOS 14.8; Scale/3.00)',
        'Accept-Language': 'de-DE;q=1, uk-DE;q=0.9, en-DE;q=0.8',
        'X-Authorization':
          'Timestamp=9999999999, Nonce=fee66616-58dd-4bcb-be79-fe092d800a21, AccessKey=4d11b6b9d5ea4d19a829adbb9714b057, Signature=' +
          signature,
      },
      data: body,
    })
      .then(async (res) => {
        this.log.debug(JSON.stringify(res.data));
        if (res.data.error_code) {
          this.log.error(JSON.stringify(res.data));
          return;
        }
        this.log.info(`Found ${res.data.result?.totalNum} devices`);

        for (const device of res.data.result?.deviceList || []) {
          const id = device.deviceId;
          this.devices[id] = device;
          const name = this.decodeDeviceName(device.alias, device.deviceName || id);
          this.log.debug(`Found device ${id} ${name}`);
          await this.extendObject(id, {
            type: 'device',
            common: {
              name: name,
            },
            native: {},
          });
          await this.setObjectNotExistsAsync(id + '.connected', {
            type: 'state',
            common: {
              name: 'Device connected',
              type: 'boolean',
              role: 'indicator.reachable',
              read: true,
              write: false,
              def: false,
            },
            native: {},
          });
          await this.setObjectNotExistsAsync(id + '.remote', {
            type: 'channel',
            common: {
              name: 'Remote Controls',
            },
            native: {},
          });

          type RemoteEntry = { command: string; name: string; type?: string; role?: string; def?: any };

          const baseRemotes: RemoteEntry[] = [
            { command: 'refresh', name: 'True = Refresh' },
            { command: 'setPowerState', name: 'True = On, False = Off' },
            { command: 'setLedEnabled', name: 'LED Indicator On/Off' },
            { command: 'setAutoUpdate', name: 'Firmware Auto-Update On/Off' },
          ];
          const plugExtras: RemoteEntry[] = [
            { command: 'setAutoOff', name: 'Auto-Off On/Off' },
            { command: 'setAutoOffDelay', name: 'Auto-Off Delay (minutes)', type: 'number', def: 120, role: 'level' },
            { command: 'setChildProtection', name: 'Button Lock On/Off' },
          ];
          const energyExtras: RemoteEntry[] = [
            ...plugExtras,
            { command: 'setPowerProtection', name: 'Overload Protection On/Off' },
            { command: 'setPowerProtectionThreshold', name: 'Overload Threshold (Watts)', type: 'number', def: 2300, role: 'level' },
          ];
          const lightExtras: RemoteEntry[] = [
            { command: 'setBrightness', name: 'Brightness (0-100)', type: 'number', role: 'level.brightness', def: 5 },
            { command: 'setColorTemp', name: 'Color Temp (2500-6500K)', type: 'number', role: 'level.color.temperature', def: 3e3 },
            { command: 'setColor', name: 'Color (hue, saturation)', def: '30, 100', type: 'string' },
            { command: 'setLightEffect', name: 'Light Effect (id/off)', type: 'string', def: 'off', role: 'text' },
            { command: 'setGradualOnOff', name: 'Gradual On/Off' },
          ];
          const fanExtras: RemoteEntry[] = [
            { command: 'setFanSpeedLevel', name: 'Fan Speed (0-4)', type: 'number', def: 0, role: 'level' },
            { command: 'setFanSleepMode', name: 'Fan Sleep Mode On/Off' },
          ];
          const hubExtras: RemoteEntry[] = [
            { command: 'setPowerStateChild', name: 'childId,true' },
            { command: 'playAlarm', name: 'True = Play Alarm' },
            { command: 'stopAlarm', name: 'True = Stop Alarm' },
            { command: 'setAlarmVolume', name: 'Alarm Volume (mute/low/normal/high)', type: 'string', def: 'normal', role: 'text' },
            { command: 'setAlarmDuration', name: 'Alarm Duration (seconds)', type: 'number', def: 10, role: 'level' },
          ];
          const thermostatExtras: RemoteEntry[] = [
            { command: 'setTargetTemperature', name: 'Target Temperature', type: 'number', def: 20, role: 'level.temperature' },
            { command: 'setTemperatureOffset', name: 'Temperature Offset (-10..10)', type: 'number', def: 0, role: 'level' },
            { command: 'setFrostProtection', name: 'Frost Protection On/Off' },
          ];
          const chimeExtras: RemoteEntry[] = [
            { command: 'playAlarm', name: 'True = Play Chime' },
            { command: 'stopAlarm', name: 'True = Stop Chime' },
            { command: 'setVolume', name: 'Chime Volume (1-15)', type: 'number', def: 8, role: 'level.volume' },
            { command: 'setRingType', name: 'Ring Type', type: 'string', def: '', role: 'text' },
          ];
          const cameraRemotes: RemoteEntry[] = [
            { command: 'refresh', name: 'True = Refresh' },
            { command: 'setAlertConfig', name: 'Alarm On/Off' },
            { command: 'setLensMaskConfig', name: 'Privacy (Eyes) On/Off' },
            { command: 'setForceWhitelampState', name: 'Force Whitelamp On/Off' },
            { command: 'setLedStatus', name: 'LED On/Off' },
            { command: 'setMsgPushConfig', name: 'Notifications On/Off' },
            { command: 'setDetectionConfig', name: 'Motion Detection On/Off' },
            { command: 'setAutoTrackTarget', name: 'Auto Track On/Off' },
            { command: 'setPersonDetection', name: 'Person Detection On/Off' },
            { command: 'setVehicleDetection', name: 'Vehicle Detection On/Off' },
            { command: 'setPetDetection', name: 'Pet Detection On/Off' },
            { command: 'setBabyCryDetection', name: 'Baby Cry Detection On/Off' },
            { command: 'setBarkDetection', name: 'Bark Detection On/Off' },
            { command: 'setMeowDetection', name: 'Meow Detection On/Off' },
            { command: 'setGlassBreakDetection', name: 'Glass Break Detection On/Off' },
            { command: 'setTamperDetection', name: 'Tamper Detection On/Off' },
            { command: 'setLineCrossingDetection', name: 'Line Crossing Detection On/Off' },
            { command: 'setImageFlipVertical', name: 'Image Flip On/Off' },
            { command: 'setLensDistortionCorrection', name: 'Lens Distortion Correction On/Off' },
            { command: 'setRecordAudio', name: 'Record Audio On/Off' },
            { command: 'setAutoUpgrade', name: 'Auto Firmware Upgrade On/Off' },
            { command: 'setHDR', name: 'HDR On/Off' },
            { command: 'setCoverConfig', name: 'Privacy Zones On/Off' },
            { command: 'setRecordPlan', name: 'SD Card Recording On/Off' },
            { command: 'moveMotor', name: 'Move Camera X,Y (-360..360, -45..45)', type: 'string', def: '0, 0', role: 'text' },
            { command: 'moveMotorStep', name: 'Angle (0-360)', type: 'string', def: '180', role: 'text' },
            { command: 'moveToPreset', name: 'Move to Preset (id or name)', type: 'string', def: '1', role: 'text' },
            { command: 'calibrateMotor', name: 'True = Calibrate Motor' },
            { command: 'savePreset', name: 'Save Preset (name)', type: 'string', def: '', role: 'text' },
            { command: 'deletePreset', name: 'Delete Preset (id)', type: 'string', def: '', role: 'text' },
            { command: 'setCruise', name: 'Patrol (x/y/off)', type: 'string', def: 'off', role: 'text' },
            { command: 'startManualAlarm', name: 'True = Start Alarm' },
            { command: 'stopManualAlarm', name: 'True = Stop Alarm' },
            { command: 'setAlarmMode', name: 'Alarm Mode (both/light/sound/off)', type: 'string', def: 'off', role: 'text' },
            { command: 'setDayNightMode', name: 'Day/Night Mode (auto/on/off)', type: 'string', def: 'auto', role: 'text' },
            { command: 'setLightFrequencyMode', name: 'Light Frequency (auto/50/60)', type: 'string', def: 'auto', role: 'text' },
            { command: 'setSpeakerVolume', name: 'Speaker Volume (0-100)', type: 'number', def: 50, role: 'level' },
            { command: 'setMicrophoneVolume', name: 'Microphone Volume (0-100)', type: 'number', def: 50, role: 'level' },
            { command: 'setMotionDetectionSensitivity', name: 'Motion Sensitivity (high/normal/low)', type: 'string', def: 'normal', role: 'text' },
            { command: 'setPersonDetectionSensitivity', name: 'Person Sensitivity (high/normal/low)', type: 'string', def: 'normal', role: 'text' },
            { command: 'setOsd', name: 'OSD Label Text', type: 'string', def: '', role: 'text' },
            { command: 'reboot', name: 'True = Reboot Camera' },
            { command: 'formatSdCard', name: 'True = Format SD Card' },
          ];

          // Select remotes based on device type
          let remoteArray: RemoteEntry[];
          const dn = device.deviceName || '';
          if (device.deviceType.includes('CAMERA') || device.deviceType.includes('DOORBELL')) {
            remoteArray = cameraRemotes;
          } else if (device.deviceType.includes('CHIME') || dn.startsWith('D100')) {
            remoteArray = [...baseRemotes, ...chimeExtras];
          } else if (dn.startsWith('P110') || dn.startsWith('P115')) {
            remoteArray = [...baseRemotes, ...energyExtras];
          } else if (dn.startsWith('P')) {
            remoteArray = [...baseRemotes, ...plugExtras];
          } else if (dn.startsWith('L') || dn.startsWith('KL')) {
            remoteArray = [...baseRemotes, ...lightExtras];
          } else if (dn.startsWith('F')) {
            remoteArray = [...baseRemotes, ...fanExtras];
          } else if (dn.startsWith('H') || dn.startsWith('KH')) {
            remoteArray = [...baseRemotes, ...hubExtras];
          } else if (dn.startsWith('KE')) {
            remoteArray = [...baseRemotes, ...thermostatExtras];
          } else {
            remoteArray = [...baseRemotes, ...plugExtras];
          }
          remoteArray.forEach((remote) => {
            this.extendObject(id + '.remote.' + remote.command, {
              type: 'state',
              common: {
                name: remote.name || '',
                type: (remote.type || 'boolean') as ioBroker.CommonType,
                role: remote.role || 'switch',
                def: remote.def != null ? remote.def : false,
                write: true,
                read: true,
              },
              native: {},
            });
          });
          this.json2iob.parse(id, device, { channelName: name });

          //try new API

          await this.requestClient({
            method: 'get',
            url: 'https://euw1-app-server.iot.i.tplinknbu.com/v1/things/' + id + '/details',
            headers: {
              'x-locale': 'de',
              Authorization: 'ut|' + this.session.token,
              'app-cid': 'app:TP-Link_Tapo_iOS:' + this.termId,
              'x-ospf': 'iOS 14.8',
              'x-app-name': 'TP-Link_Tapo_iOS',
              Accept: '*/*',
              'Accept-Language': 'de-DE;q=1, uk-DE;q=0.9, en-DE;q=0.8',
              'Content-Type': 'application/json;UTF-8',
              'User-Agent': 'Tapo/2.9.7 (iPhone; iOS 14.8; Scale/3.00)',
              'x-term-id': this.termId,
              'x-app-version': '2.9.7',
              'x-net-type': 'wifi',
            },
          })
            .then(async (res) => {
              this.log.debug(JSON.stringify(res.data));
              if (res.data.error_code) {
                this.log.error(JSON.stringify(res.data));
                return;
              } else {
                this.devices[id] = { ...this.devices[id], ...res.data };
              }
            })
            .catch((error) => {
              this.log.warn(error);
              error.response && this.log.error(JSON.stringify(error.response.data));
            });
          //no ip via new API try old api
          if (!this.devices[id].ip) {
            const body = `{
              "requestData": {
                "method": "multipleRequest",
                "params": {
                  "requests": [{
                    "method": "getDeviceIpAddress",
                    "params": {
                      "network": {
                        "name": "wan"
                      }
                    }
                  }]
                }
              },
              "deviceId": "${id}"
            }`;
            const md5 = crypto.createHash('md5').update(body).digest('base64');
            this.log.debug(md5);
            const content = md5 + '\n9999999999\nfee66616-58dd-4bcb-be79-fe092d800a21\n/api/v2/common/passthrough';
            const signature = crypto.createHmac('sha1', this.secret).update(content).digest('hex');
            await this.requestClient({
              method: 'post',
              url: `https://n-euw1-wap-gw.tplinkcloud.com/api/v2/common/passthrough?token=${this.session.token}&termID=${this.termId}&appVer=2.8.21&locale=de_DE&appName=TP-Link_Tapo_iOS&netType=wifi&model=iPhone10%2C5&termName=iPhone&termMeta=3&brand=TPLINK&ospf=iOS%2014.8`,
              headers: {
                'Content-Type': 'application/json;UTF-8',
                'Content-MD5': md5,
                Accept: '*/*',
                'User-Agent': 'Tapo/2.8.21 (iPhone; iOS 14.8; Scale/3.00)',
                'Accept-Language': 'de-DE;q=1, uk-DE;q=0.9, en-DE;q=0.8',
                'X-Authorization':
                  'Timestamp=9999999999, Nonce=fee66616-58dd-4bcb-be79-fe092d800a21, AccessKey=4d11b6b9d5ea4d19a829adbb9714b057, Signature=' +
                  signature,
              },
              data: body,
            })
              .then(async (res) => {
                this.log.debug(JSON.stringify(res.data));
                let result: any = {};
                if (res.data.error_code) {
                  this.log.error(JSON.stringify(res.data));
                } else {
                  result = res.data.result?.responseData?.result?.responses[0]?.result?.network?.wan;
                  result.ip = result.ipaddr;
                  this.log.info(`Device ${id} has IP ${result.ip}`);
                  delete result['.name'];
                  delete result['.type'];
                  // result = res.data.result?.responseData?.result;
                  this.devices[id] = { ...this.devices[id], ...result };
                }
              })
              .catch((error) => {
                this.log.warn(error);
                error.response && this.log.error(JSON.stringify(error.response.data));
              });
          }
          if (!this.devices[id].ip) {
            const ipState = await this.getStateAsync(id + '.ip');
            if (ipState && ipState.val) {
              this.devices[id].ip = ipState.val;
            } else {
              await this.setObjectNotExistsAsync(id + '.ip', {
                type: 'state',
                common: {
                  name: 'IP',
                  write: true,
                  read: true,
                  type: 'string',
                  role: 'text',
                },
                native: {},
              });
              this.log.warn(`No IP found for ${id} put the device online or set the ip state manually`);
            }
          }
          this.json2iob.parse(id, this.devices[id]);
          if (this.devices[id].ip) {
            const initResult = await this.initDevice(id)
              .then(() => {
                this.log.info(`Initialized ${id}`);
              })
              .catch((e: any) => {
                this.log.error(e?.message || e || 'initDevice failed');
              });
            this.log.debug(`initResult  camera ${id} ${JSON.stringify(initResult)}`);
          }
        }
      })
      .catch((error) => {
        this.log.warn(error);
        error.response && this.log.error(JSON.stringify(error.response.data));
      });

    await this.setObjectNotExistsAsync('deviceList', {
      type: 'state',
      common: {
        name: 'Cached device list',
        write: false,
        read: true,
        type: 'string',
        role: 'json',
      },
      native: {},
    });

    await this.setStateAsync('deviceList', JSON.stringify(this.devices), true);
  }
  async initDevice(id: string): Promise<void> {
    const device = this.devices[id];
    if (!device.ip) {
      this.log.warn(`No IP found for ${id}`);
      return;
    }
    this.log.info(`Init device ${id} type ${device.deviceName} with ip ${device.ip}`);

    let port: number | undefined;
    let useHttps: boolean | undefined;
    let discovery: Awaited<ReturnType<typeof discoverDevice>> = null;
    try {
      this.log.debug(`UDP discovery for ${device.ip} on port 20002`);
      discovery = await discoverDevice(device.ip, 3000);
      if (discovery) {
        port = discovery.http_port;
        useHttps = discovery.https;
        this.log.info(
          `UDP discovery for ${device.ip}: port=${port} https=${useHttps} encrypt=${discovery.encrypt_type} lv=${discovery.login_version} mac=${discovery.mac}`,
        );
      } else {
        this.log.debug(`UDP discovery for ${device.ip}: no response (will use default port 80)`);
      }
    } catch (e: any) {
      this.log.debug(`UDP discovery failed for ${device.ip}: ${e?.message || e}`);
    }

    let deviceObject: any;
    if (device.deviceName === 'P100') {
      deviceObject = new P100(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    } else if (device.deviceName.startsWith('P110') || device.deviceName.startsWith('P115')) {
      deviceObject = new P110(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    } else if (device.deviceName === 'L510E') {
      deviceObject = new L510E(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    } else if (device.deviceName === 'L520E') {
      deviceObject = new L520E(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    } else if (
      device.deviceName.startsWith('L530') ||
      device.deviceName.startsWith('L535') ||
      device.deviceName.startsWith('L630')
    ) {
      // Multicolor bulbs. Match by prefix so hardware/name variants like
      // "L530 Series" (hw 1.0) or "L530E" still get the color/color-temp class.
      deviceObject = new L530(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    } else if (device.deviceName.startsWith('L') || device.deviceName.startsWith('KL')) {
      deviceObject = new L510E(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    } else if (
      device.deviceType?.includes('CAMERA') ||
      device.deviceType?.includes('DOORBELL') ||
      device.deviceName.startsWith('C') ||
      device.deviceName.startsWith('TC')
    ) {
      // Cameras and video doorbells use the local camera protocol (HTTPS + ONVIF).
      // Cameras report deviceType SMART.IPCAMERA, video doorbells SMART.TAPODOORBELL.
      // NOTE: do not route by a plain "D" name prefix - Chimes (D100C) are
      // SMART.TAPOCHIME and speak the plug/TPAP protocol on port 80, not the camera
      // protocol, so they must fall through to the P100 path below.
      if (device.deviceName.startsWith('C4') && !(this.config as any).enableBatteryDevices) {
        this.log.warn('Battery device found but ignored. Please enable in settings and check regularly the battery status');
        return;
      }
      if (!this.config.streamusername || !this.config.streampassword) {
        this.log.warn(`No stream username or password. No motion detection available`);
      }
      deviceObject = new TAPOCamera(this.log, {
        name: device.deviceName,
        ipAddress: device.ip,
        password: this.config.password,
        streamUser: this.config.streamusername || '',
        streamPassword: this.config.streampassword || '',
        disableStreaming: true,
        loginVersion: discovery?.login_version,
        port,
        useHttps,
        encryptType: discovery?.encrypt_type,
        tpapPreferred: discovery?.tpap_preferred,
        pake: discovery?.pake,
        userHashType: discovery?.user_hash_type,
        tpapPort: discovery?.tpap_port,
        tpapTls: discovery?.tpap_tls,
        mac: discovery?.mac,
      });

      //new Camera(this.log, device.ip, this.config.username, this.config.password, 2);

      this.deviceObjects[id] = deviceObject;
      // getDeviceInfo uses ONVIF (port 2020). Battery doorbells (e.g. D210) paired
      // to a hub are not locally reachable and throw EHOSTUNREACH here - don't let
      // that abort init, otherwise the ringEvent state / doorbell setup below never
      // runs. Continue with whatever info we have.
      try {
        const deviceInfo = await deviceObject.getDeviceInfo(true);
        this.log.info(`${id} Received device info ${JSON.stringify(deviceInfo)}`);
        this.log.debug(JSON.stringify(deviceInfo));
        this.json2iob.parse(id, deviceInfo);
      } catch (e: any) {
        const msg = e?.message || String(e);
        this.log.info(`Camera ${id} device info unavailable (${msg}). Continuing (battery/hub doorbells are not locally reachable).`);
      }
      this.log.debug(`Init event emitter for ${id}`);
      try {
        const eventEmitter = await deviceObject.getEventEmitter();
        await this.setObjectNotExistsAsync(id + '.motionEvent', {
          type: 'state',
          common: {
            name: 'Motion detected',
            type: 'boolean',
            role: 'boolean',
            def: false,
            write: false,
            read: true,
          },
          native: {},
        });
        this.log.debug('Init event listener for "motion"');
        eventEmitter.addListener('motion', async (motionDetected: any) => {
          await this.setStateAsync(id + '.motionEvent', motionDetected, true);
          this.log.debug(`[${device.deviceName}] "Motion detected" ${motionDetected}`);
        });
      } catch (e: any) {
        const msg = e?.message || String(e);
        if (
          msg.includes('ECONNREFUSED') ||
          msg.includes('EHOSTUNREACH') ||
          msg.includes('ETIMEDOUT') ||
          msg.includes('ENETUNREACH')
        ) {
          this.log.info(`ONVIF port 2020 not reachable for ${device.ip}. Enable ONVIF in the Tapo app under camera settings to use motion events.`);
        } else {
          this.log.debug(`ONVIF event emitter failed for ${device.ip}: ${msg}`);
        }
      }

      // Doorbells (D-series, e.g. D235) fire a ring event. Two detection paths:
      //  1. UDP broadcast on port 20005 (immediate) - primary.
      //  2. getLastAlarmInfo polling (best-effort fallback) - handled in updateDevices.
      const isDoorbell =
        device.deviceType?.includes('DOORBELL') ||
        (device.deviceType?.includes('CAMERA') && device.deviceName?.startsWith('D')) ||
        String(device.deviceName || '').toUpperCase().startsWith('D');
      if (isDoorbell) {
        await this.setObjectNotExistsAsync(id + '.ringEvent', {
          type: 'state',
          common: {
            name: 'Doorbell ring',
            type: 'boolean',
            role: 'sensor',
            def: false,
            write: false,
            read: true,
          },
          native: {},
        });
        this.deviceObjects[id].isDoorbell = true;
        DoorbellMonitor.register(this.log, device.ip, () => this.fireRingEvent(id));
        this.log.debug(`Doorbell ring detection enabled for ${id} (${device.ip})`);
      }

      // Publish the configured PTZ presets (id -> name) so the user knows which
      // names/ids moveToPreset accepts. Best-effort: only PTZ cameras have presets.
      if (this.deviceObjects[id].getPresets) {
        try {
          const presets = await this.deviceObjects[id].getPresets();
          if (presets && Object.keys(presets).length) {
            await this.json2iob.parse(id + '.presets', presets);
          }
        } catch (e: any) {
          this.log.debug(`getPresets failed for ${id}: ${e?.message || e}`);
        }
      }
      return;
    } else if (device.deviceType?.includes('CHIME') || device.deviceName.startsWith('D100')) {
      // Standalone smart chime (D100C). Speaks the plug/TPAP protocol on port 80,
      // so it uses the P100-based D100C class and the normal handshake flow below.
      deviceObject = new D100C(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    } else {
      this.log.info(`Unknown device type ${device.deviceName} init as P100`);
      deviceObject = new P100(this.log, device.ip, this.config.username, this.config.password, 2, port, useHttps);
    }
    this.deviceObjects[id] = deviceObject;
    try {
      await deviceObject.handshake();
      if (deviceObject.is_klap) {
        this.log.debug('Detected KLAP device');
        try {
          await deviceObject.handshake_new();
        } catch (error: any) {
          this.log.info('KLAP Handshake failed, trying TPAP/SPAKE2+');
          this.log.debug(error?.message || error);
          try {
            await deviceObject.handshake_tpap();
            this.log.info('TPAP handshake successful for ' + device.ip);
          } catch (tpapError: any) {
            this.log.debug('TPAP also failed: ' + (tpapError?.message || tpapError));
            this.log.info('KLAP and TPAP Handshake failed for ' + device.ip + '. Try old handshake');
            deviceObject.is_klap = false;
            deviceObject.is_tpap = false;
            try {
              await deviceObject.reAuthenticate();
            } catch {
              this.log.info('All handshakes failed for ' + device.ip + '. Will retry on next poll.');
              await this.setDeviceConnected(id, false);
              return;
            }
          }
        }
      } else {
        try {
          await deviceObject.login();
        } catch {
          this.log.info('Login failed for ' + device.ip + '. Will retry on next poll.');
          await this.setDeviceConnected(id, false);
          return;
        }
      }
    } catch {
      this.log.info('Device ' + device.ip + ' not reachable. Will retry on next poll.');
      await this.setDeviceConnected(id, false);
      return;
    }
    try {
      const sysInfo = await deviceObject.getDeviceInfo(true);
      if (!sysInfo || sysInfo.request) {
        this.log.error('Malformed response sysinfo');
        this.log.error(JSON.stringify(sysInfo));
        return;
      }
      this.json2iob.parse(id, sysInfo);
      await this.setDeviceConnected(id, true);
      if (this.deviceObjects[id].getEnergyUsage) {
        this.log.debug('Receive energy usage');
        const energyUsage = await this.deviceObjects[id].getEnergyUsage();
        this.log.debug(JSON.stringify(energyUsage));
        this.json2iob.parse(id, energyUsage);
      }
      const childList = await this.deviceObjects[id].getChildDevices();
      this.log.debug('Childlist: ' + JSON.stringify(childList));
      if (childList && childList.error_code === 0) {
        this.json2iob.parse(id + '.childlist', childList);
      }
    } catch (error: any) {
      this.log.debug('Get Device Info failed for ' + device.ip + ': ' + (error?.message || error));
      await this.setDeviceConnected(id, false);
    }
  }

  private ringTimeouts: Record<string, NodeJS.Timeout> = {};

  private childRemotesCreated = new Set<string>();

  private static readonly trvRemotes: { command: string; name: string; type: ioBroker.CommonType; role: string }[] = [
    { command: 'setTargetTemperature', name: 'Target Temperature (turns heating on)', type: 'number', role: 'level.temperature' },
    { command: 'setFrostProtection', name: 'Frost Protection On/Off (on = heating off)', type: 'boolean', role: 'switch' },
    { command: 'setTemperatureOffset', name: 'Temperature Offset (-10..10)', type: 'number', role: 'level' },
    { command: 'setChildProtection', name: 'Child Lock On/Off', type: 'boolean', role: 'switch' },
  ];

  /** Create writable remotes for each TRV behind a SMART-protocol hub. */
  async createChildRemotes(hubId: string, childList: any): Promise<void> {
    for (const child of childList?.result?.child_device_list || []) {
      if (child.category !== 'subg.trv' || this.childRemotesCreated.has(child.device_id)) {
        continue;
      }
      const base = `${hubId}.childremote.${child.device_id}`;
      const name = this.isBase64(child.nickname) ? Buffer.from(child.nickname, 'base64').toString('utf8') : child.device_id;
      await this.extendObject(base, { type: 'channel', common: { name }, native: {} });
      for (const r of Tapo.trvRemotes) {
        await this.extendObject(`${base}.${r.command}`, {
          type: 'state',
          common: { name: r.name, type: r.type, role: r.role, read: true, write: true },
          native: {},
        });
      }
      this.childRemotesCreated.add(child.device_id);
    }
  }

  /** Send a TRV remote write to the child through its hub. */
  async handleChildRemote(hubId: string, childId: string, command: string, state: ioBroker.State): Promise<void> {
    const paramsFor: { [key: string]: Record<string, any> } = {
      setTargetTemperature: { target_temp: Number(state.val), frost_protection_on: false },
      setFrostProtection: { frost_protection_on: !!state.val },
      setTemperatureOffset: { temp_offset: Number(state.val) },
      setChildProtection: { child_protection: !!state.val },
    };
    const params = paramsFor[command];
    const hub = this.deviceObjects[hubId];
    if (!params || !hub?.sendHubChildCommand) {
      this.log.error(`Hub ${hubId} has no child command ${command}`);
      return;
    }
    try {
      const result = await hub.sendHubChildCommand(childId, 'set_device_info', params);
      const code = Number(result?.responseData?.error_code ?? result?.error_code ?? 0);
      if (code !== 0) {
        this.log.error(`${command}=${state.val} for ${childId} failed: ${JSON.stringify(result)}`);
        return;
      }
      this.log.info(`${command} was set to ${state.val} for ${childId} via hub ${hubId}`);
      await this.setState(`${hubId}.childremote.${childId}.${command}`, state.val, true);
      this.refreshTimeout && clearTimeout(this.refreshTimeout);
      this.refreshTimeout = setTimeout(() => this.updateDevices(), 2 * 1000);
    } catch (error: any) {
      this.log.error(`${command} for ${childId} failed: ${error?.message || error}`);
    }
  }

  /** Pulse the doorbell ringEvent state: set true, then auto-reset to false after 2s. */
  private fireRingEvent(id: string): void {
    this.log.debug(`Doorbell ring for ${id}`);
    this.setState(id + '.ringEvent', true, true);
    if (this.ringTimeouts[id]) {
      clearTimeout(this.ringTimeouts[id]);
    }
    this.ringTimeouts[id] = setTimeout(() => {
      this.setState(id + '.ringEvent', false, true);
      delete this.ringTimeouts[id];
    }, 2000);
  }

  private faceBusy = new Set<string>();
  private eventFrameStopping = false;
  private eventFrameTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private temporaryVideos = new Map<string, {video: Buffer; timer: ReturnType<typeof setTimeout>}>();

  private clearTemporaryVideo(key: string) {
    const item=this.temporaryVideos.get(key);
    if(item)clearTimeout(item.timer);
    this.temporaryVideos.delete(key);
  }
  private onVideoMessage(obj: ioBroker.Message) {
    if(!obj?.callback || !['readEventVideo','releaseEventVideo'].includes(obj.command))return;
    const token=String(obj.message?.token||''), device=String(obj.message?.device||'');
    const key=device+':'+token, item=this.temporaryVideos.get(key);
    let response;
    if(obj.command==='releaseEventVideo'){this.clearTemporaryVideo(key);response={ok:true};}
    else if(!item)response={error:'Temporäres Video abgelaufen. Bitte erneut laden.'};
    else {
      const offset=Number(obj.message?.offset);
      if(!Number.isSafeInteger(offset)||offset<0||offset>=item.video.length)response={error:'Ungültiger Videoabschnitt'};
      else response={data:item.video.subarray(offset,offset+256*1024).toString('base64'),total:item.video.length};
    }
    this.sendTo(obj.from,obj.command,response,obj.callback);
  }
  private async cleanupLegacyVideos(): Promise<void> {
    const objects=await this.getAdapterObjectsAsync();
    for(const id of Object.keys(objects)){
      const local=id.startsWith(this.namespace+'.')?id.slice(this.namespace.length+1):id;
      if(/^[^.]+\.faceRecognition\.eventVideos$/.test(local)){
        await this.delObjectAsync(local,{recursive:true}).catch(error=>this.log.warn('Legacy video cleanup: '+String(error)));
      }
    }
  }
  private async processPendingEventFrame(deviceId: string, catalog: any[]): Promise<void> {
    const base = deviceId + '.faceRecognition';
      const pending = await this.getStateAsync(base + '.requestEventVideo');
      if (!pending || pending.ack || !pending.val) return;
      let job = JSON.parse('{}');
      try {job=JSON.parse(String(pending.val));}catch{}
      const token=String(job?.token||''), start=Number(job?.eventTime);
      await this.setStateAsync(base+'.requestEventVideo','',true);
      await this.setStateAsync(base+'.eventVideoResult',JSON.stringify({token,status:'loading'}),true);
      try {
        const matches=catalog.filter(e=>e.startTime===start);
        if(!/^[a-zA-Z0-9_-]{1,80}$/.test(token)||!Number.isSafeInteger(start)||!matches.length)throw new Error('Invalid event');
        if((await this.getStateAsync(base+'.enabled'))?.val!==true)throw new Error('Face recognition disabled');
        const end=Math.min(start+120,Math.max(...matches.map(e=>Number(e.endTime)||start)));
        if(end<=start)throw new Error('No valid recording end time in event');
        const fs= require('node:fs/promises'),os=require('node:os'),path=require('node:path');
        const {execFile}=require('node:child_process'),{promisify}=require('node:util');
        const key=deviceId+':'+token;
        // Only one completed video per camera, retained in RAM for five minutes.
        for(const old of this.temporaryVideos.keys())if(old.startsWith(deviceId+':'))this.clearTemporaryVideo(old);
        {
          const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tapo-video-'));
          try{
            const input=path.join(dir,'input.ts'),output=path.join(dir,'output.mp4');
            // Check dependency before requesting camera data.
            await promisify(execFile)('ffmpeg',['-version'],{timeout:10000}).catch(()=>{throw new Error('FFmpeg not available on ioBroker host')});
            const data=await this.deviceObjects[deviceId].getRecordingSnapshot(start,'',end);
            await fs.writeFile(input,data);
            if(!data.length)throw new Error('Camera returned empty MPEG-TS');
            const probe=await promisify(execFile)('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=codec_name,width,height:format=duration','-of','json',input],{timeout:15000,maxBuffer:1024*1024});
            const meta=JSON.parse(probe.stdout);
            if(!meta.streams?.length)throw new Error('MPEG-TS contains no video stream');
            const duration=Number(meta.format?.duration);
            const seconds=Number.isFinite(duration)&&duration>0?Math.max(duration,end-start):end-start;
            const bitrate=Math.max(150,Math.min(1800,Math.floor(8*1024*1024*8/seconds/1000)));
            await promisify(execFile)('ffmpeg',['-nostdin','-v','error','-y','-i',input,'-map','0:v:0','-vf','scale=w=min(1280\\,iw):h=-2','-c:v','libx264','-preset','veryfast','-b:v',bitrate+'k','-maxrate',bitrate+'k','-bufsize',bitrate*2+'k','-pix_fmt','yuv420p','-an','-movflags','+faststart',output],{timeout:90000,maxBuffer:1024*1024});
            const file=await fs.readFile(output);
            const sizes='TS '+(data.length/1048576).toFixed(2)+' MiB, MP4 '+(file.length/1048576).toFixed(2)+' MiB, duration '+seconds.toFixed(1)+' s';
            if(!file.length)throw new Error('MP4 is empty ('+sizes+')');
            if(file.length>12*1024*1024)throw new Error('MP4 exceeds 12 MiB cache limit ('+sizes+')');
            const check=await promisify(execFile)('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=codec_name:format=duration','-of','json',output],{timeout:15000,maxBuffer:1024*1024});
            const verified=JSON.parse(check.stdout);
            if(!verified.streams?.length||!(Number(verified.format?.duration)>0))throw new Error('MP4 contains no playable video ('+sizes+')');
            if(this.eventFrameStopping)throw new Error('Adapter stopping');
            const timer=setTimeout(()=>this.clearTemporaryVideo(key),300000);
            this.temporaryVideos.set(key,{video:file,timer});
          }finally{await fs.rm(dir,{recursive:true,force:true});}
        }
        await this.setStateAsync(base+'.eventVideoResult',JSON.stringify({token,status:'success',start,end}),true);
      }catch(error){
        await this.setStateAsync(base+'.eventVideoResult',JSON.stringify({token,status:'error',error:(error instanceof Error?error.message:String(error)).slice(0,500)}),true);
      }
  }

  private async drainEventFrame(deviceId: string): Promise<void> {
    if (this.faceBusy.has(deviceId) || this.eventFrameStopping) return;
    this.faceBusy.add(deviceId);
    const base = deviceId + '.faceRecognition';
    try {
      const raw = JSON.parse(String((await this.getStateAsync(base + '.availableEvents'))?.val || '[]'));
      await this.processPendingEventFrame(deviceId, Array.isArray(raw) ? raw : []);
    } catch (error) {
      // State failures must not produce repeated log messages.
      const pending = await this.getStateAsync(base + '.requestEventVideo').catch(() => null);
      if (pending && !pending.ack && pending.val) {
        let job = JSON.parse('{}');
        try { job = JSON.parse(String(pending.val)); } catch {}
        await this.setStateAsync(base + '.requestEventVideo', '', true).catch(() => undefined);
        await this.setStateAsync(base + '.eventVideoResult', JSON.stringify({token:job?.token,status:'error',error:String(error).slice(0,300)}),true).catch(() => undefined);
      }
    } finally {
      this.faceBusy.delete(deviceId);
    }
    await this.schedulePendingEventFrame(deviceId);
  }
  private async schedulePendingEventFrame(deviceId: string): Promise<void> {
    if (this.eventFrameStopping || this.faceBusy.has(deviceId) || this.eventFrameTimers.has(deviceId)) return;
    const pending = await this.getStateAsync(deviceId + '.faceRecognition.requestEventVideo').catch(() => null);
    if (!pending || pending.ack || !pending.val || this.eventFrameStopping || this.faceBusy.has(deviceId) || this.eventFrameTimers.has(deviceId)) return;
    const timer = setTimeout(() => {
      this.eventFrameTimers.delete(deviceId);
      void this.drainEventFrame(deviceId).catch(() => undefined);
    }, 100);
    this.eventFrameTimers.set(deviceId, timer);
  }

  private async processFaceEvents(deviceId: string, events: unknown): Promise<void> {
    if (this.faceBusy.has(deviceId)) return;
    this.faceBusy.add(deviceId);
    const base = deviceId + '.faceRecognition';
    try {
      await this.setObjectNotExistsAsync(base, { type: 'channel', common: { name: 'Face recognition' }, native: {} });
      const definitions = [
        ['enabled', 'boolean', true, false],
        ['faceDatabase', 'string', true, '{}'],
        ['faceLinks', 'string', true, ''],
        ['archivedFaceIds', 'string', true, '{}'],
        ['localPersonPortraits', 'string', true, '{}'],
        ['lastPersonId', 'string', false, ''],
        ['nativeFaces', 'string', false, '[]'],
        ['faceActivity', 'string', false, '{}'],
        ['nativeFaceSyncTime', 'number', false, 0],
        ['nativeFaceSyncStatus', 'string', false, 'idle'],
        ['requestNativeFaceSync', 'boolean', true, false],
        ['requestFaceImage', 'string', true, ''],
        ['faceImage', 'string', false, ''],
        ['faceImageId', 'string', false, ''],
        ['faceImageStatus', 'string', false, 'idle'],
        ['faceImageError', 'string', false, ''],
        ['autoFaceImages', 'boolean', true, true],
        ['faceImageCacheIndex', 'string', false, '{}'],
        ['faceImageCacheProgress', 'string', false, '{}'],
        ['lastFaceId', 'string', false, ''],
        ['lastName', 'string', false, ''],
        ['lastTimestamp', 'number', false, 0],
        ['lastEventId', 'string', false, ''],
        ['known', 'boolean', false, false],
        ['eventCount', 'number', false, 0],
        ['lastError', 'string', false, ''],
        ['history', 'string', false, '[]'],
        ['lastImage', 'string', false, ''],
        ['lastImageTimestamp', 'number', false, 0],
        ['lastImageEventId', 'string', false, ''],
        ['snapshotSupported', 'boolean', false, false],
        ['snapshotStatus', 'string', false, 'idle'],
        ['snapshotError', 'string', false, ''],
        ['requestSnapshot', 'number', true, 0],
        ['requestEventVideo', 'string', true, ''],
        ['eventVideoResult', 'string', false, '{}'],
        ['requestHistory', 'boolean', true, false],
        ['requestFaceApiProbe', 'boolean', true, false],
        ['faceApiProbeStatus', 'string', false, 'idle'],
        ['faceApiProbeResult', 'string', false, '[]'],
        ['availableEvents', 'string', false, '[]'],
        ['historyStatus', 'string', false, 'idle'],
        ['historyDiagnostics', 'string', false, ''],
        ['lastImageFaceIds', 'string', false, '[]'],
        ['lastImagePreview', 'string', false, ''],
        ['snapshotRequestedTimestamp', 'number', false, 0],
      ] as const;
      for (const [name, type, write, initial] of definitions) {
        const id = base + '.' + name;
        await this.setObjectNotExistsAsync(id, {
          type: 'state', common: { name, type, read: true, write, role: type === 'boolean' ? 'indicator' : type === 'number' ? 'value' : 'text' }, native: {},
        });
        if (!(await this.getStateAsync(id))) await this.setStateAsync(id, initial, true);
      }
      if ((await this.getStateAsync(base + '.enabled'))?.val !== true) return;
      if ((await this.getStateAsync(base + '.requestFaceApiProbe'))?.val === true) {
        await this.setStateAsync(base + '.requestFaceApiProbe', false, true);
        await this.setStateAsync(base + '.faceApiProbeStatus', 'loading', true);
        try {
          const result = await this.deviceObjects[deviceId].probeFaceApi();
          await this.setStateAsync(base + '.faceApiProbeResult', JSON.stringify(result), true);
          await this.setStateAsync(base + '.faceApiProbeStatus', 'complete', true);
        } catch (error) {
          await this.setStateAsync(base + '.faceApiProbeStatus', 'error', true);
        }
      }
      const syncTime = Number((await this.getStateAsync(base + '.nativeFaceSyncTime'))?.val || 0);
      const syncState = await this.getStateAsync(base + '.nativeFaceSyncStatus');
      if ((await this.getStateAsync(base + '.requestNativeFaceSync'))?.val === true || (Date.now() - syncTime >= 60000 && (syncState?.val !== 'error' || Date.now() - Number(syncState.ts || 0) >= 900000))) {
        await this.setStateAsync(base + '.requestNativeFaceSync', false, true);
        await this.setStateAsync(base + '.nativeFaceSyncStatus', 'loading', true);
        try {
          const faces = await this.deviceObjects[deviceId].getNativeFaces();
          await this.setStateAsync(base + '.nativeFaces', JSON.stringify(faces), true);
          await this.setStateAsync(base + '.nativeFaceSyncTime', Date.now(), true);
          await this.setStateAsync(base + '.nativeFaceSyncStatus', 'success', true);
        } catch (error) {
          await this.setStateAsync(base + '.nativeFaceSyncStatus', 'error', true);
        }
      }
      const nativeFaces = JSON.parse(String((await this.getStateAsync(base + '.nativeFaces'))?.val || '[]'));
      const nativeNames = Object.fromEntries(nativeFaces.filter((f: any) => typeof f.name === 'string' && f.name.trim() && f.tag !== 'stranger' && !/^stranger(?:-|$)/i.test(f.name.trim()) && (typeof f.face_id === 'string' || Number.isSafeInteger(f.face_id))).map((f: any) => [String(f.face_id), f.name.trim()]));
      const database = JSON.parse(String((await this.getStateAsync(base + '.faceDatabase'))?.val ?? '{}'));
      if (!database || typeof database !== 'object' || Array.isArray(database)) throw new Error('faceDatabase must be a JSON object');
      // A stable local alias map, independent of names and camera writes.
      const cleanName = (value: unknown) => typeof value === 'string' && !/^stranger(?:-|$)/i.test(value.trim()) ? value.trim() : '';
      const ownName = (id: string) => cleanName(Object.prototype.hasOwnProperty.call(database,id) ? database[id] : nativeNames[id]);
      const isFaceId = (id: unknown) => typeof id === 'string' && /^\d{1,20}$/.test(id);
      const linkState = await this.getStateAsync(base + '.faceLinks');
      let links: Record<string,string> = {};
      if (linkState?.val === '') {
        // One-time migration: only explicitly named local aliases with exactly one
        // matching named native person. Never merge two named native records.
        if (Number((await this.getStateAsync(base + '.nativeFaceSyncTime'))?.val || 0)>0) {
          for (const [id,value] of Object.entries(database)) {
            const name=cleanName(value);
            if (!isFaceId(id) || !name || nativeNames[id]) continue;
            const matches=Object.keys(nativeNames).filter(target=>isFaceId(target)&&ownName(target).toLocaleLowerCase('de-DE')===name.toLocaleLowerCase('de-DE'));
            if(matches.length===1 && matches[0]!==id) links[id]=matches[0];
          }
          await this.setStateAsync(base + '.faceLinks',JSON.stringify(links),true);
        }
      } else {
        try {
          const parsed=JSON.parse(String(linkState?.val || '{}'));
          if(parsed && typeof parsed==='object' && !Array.isArray(parsed)) {
            for(const [id,target] of Object.entries(parsed)) if(isFaceId(id)&&isFaceId(target)&&id!==target) links[id]=String(target);
          }
        } catch { /* malformed links are ignored, never overwrite the user's data */ }
      }
      const personId = (id: string) => {
        let current=id;
        const visited=new Set<string>();
        while(links[current]) {
          if(visited.has(current)) return id;
          visited.add(current);
          current=links[current];
        }
        return current;
      };
      const personName = (id: string) => ownName(personId(id));
      const lastId = String((await this.getStateAsync(base + '.lastFaceId'))?.val || '');
      if(isFaceId(lastId)) {
        const name=personName(lastId);
        await this.setStateChangedAsync(base + '.lastPersonId',personId(lastId),true);
        await this.setStateChangedAsync(base + '.lastName',name||'Unknown',true);
        await this.setStateChangedAsync(base + '.known',Boolean(name),true);
      }
      const history = JSON.parse(String((await this.getStateAsync(base + '.history'))?.val ?? '[]')) as FaceEvent[];
      if (!Array.isArray(history)) throw new Error('Invalid face history');
      const seen = new Set(history.map(e => e.key));
      const savedImage = (await this.getStateAsync(base + '.lastImage'))?.val;
      if (typeof savedImage === 'string' && savedImage && !(await this.getStateAsync(base + '.lastImagePreview'))?.val) {
        await this.setStateAsync(base + '.lastImagePreview', '<img alt="Tapo event image" style="max-width:100%;height:auto" src="data:image/jpeg;base64,' + savedImage + '">', true);
      }
      if ((await this.getStateAsync(base + '.enabled'))?.ack === false) await this.setStateAsync(base + '.enabled', true, true);
      let available = normalizeFaceEvents(deviceId, events);
      // Observe raw normalized events before historical scan; never use reusable flattened slots.
      const pollAt = Date.now();
      let previous: any = {};
      try { previous = JSON.parse(String((await this.getStateAsync(base + '.faceActivity'))?.val || '{}')) || {}; } catch { /* start a new diagnostic buffer */ }
      const activity = new Map<string, any>();
      if (Array.isArray(previous.rows)) {
        for (const row of previous.rows) if (row && typeof row.key === 'string') activity.set(row.key, row);
      }
      const current = [];
      for (const event of available) {
        const old = activity.get(event.key);
        const name = personName(event.faceId);
        const row = { ...event, name, personId:personId(event.faceId), firstSeen: old?.firstSeen || pollAt, lastSeen: pollAt, polls: (Number(old?.polls) || 0) + 1 };
        activity.set(event.key, row);
        current.push({ ...row, repeated: Boolean(old), alreadyProcessed: seen.has(event.key) });
      }
      const rows = [...activity.values()].map(row=>({...row,name:personName(row.faceId),personId:personId(row.faceId)})).sort((a,b) => b.startTime - a.startTime || b.lastSeen - a.lastSeen).slice(0,100);
      await this.setStateAsync(base + '.faceActivity', JSON.stringify({pollAt, rawCount: Array.isArray(events) ? events.length : 0, faceCount: current.length, current, rows}), true);
      if ((await this.getStateAsync(base + '.requestHistory'))?.val === true) {
        await this.setStateAsync(base + '.requestHistory', false, true);
        await this.setStateAsync(base + '.historyStatus', 'loading', true);
        try {
          const end = Math.floor(Date.now() / 1000);
          const windows = [];
          for (let offset = 0; offset < 86400; offset += 3600) {
            const older = await this.deviceObjects[deviceId].getDetectionEvents(end - offset - 3600, end - offset);
            const raw = Array.isArray(older) ? older : [];
            const faces = normalizeFaceEvents(deviceId, raw);
            available.push(...faces);
            windows.push({ start: end - offset - 3600, raw: raw.length, faces: faces.length, alarmTypes: [...new Set(raw.map(e => e.alarm_type))], saturated: raw.length >= 10 });
            await this.setStateAsync(base + '.historyDiagnostics', JSON.stringify(windows), true);
          }
          await this.setStateAsync(base + '.historyStatus', available.length ? 'success' : 'empty', true);
        } catch (error) {
          await this.setStateAsync(base + '.historyStatus', 'error: ' + (error instanceof Error ? error.message : String(error)), true);
        }
      }
      const cached = JSON.parse(String((await this.getStateAsync(base + '.availableEvents'))?.val ?? '[]'));
      const merged = new Map([...history, ...(Array.isArray(cached) ? cached : []), ...available].map(e => [e.key, e]));
      const catalog = [...merged.values()].sort((a,b) => b.startTime - a.startTime).slice(0,1000);
      await this.setStateChangedAsync(base + '.availableEvents', JSON.stringify(catalog), true);
      const now = Math.floor(Date.now() / 1000);
      const fresh = normalizeFaceEvents(deviceId, events).filter(e => e.startTime >= now - 900 && e.startTime <= now + 60 && !seen.has(e.key));
      let count = Number((await this.getStateAsync(base + '.eventCount'))?.val ?? 0);
      for (const event of fresh) {
        const name = personName(event.faceId);
        await this.setStateAsync(base + '.lastFaceId', event.faceId, true);
        await this.setStateAsync(base + '.lastPersonId', personId(event.faceId), true);
        await this.setStateAsync(base + '.lastName', name || 'Unknown', true);
        await this.setStateAsync(base + '.known', Boolean(name), true);
        await this.setStateAsync(base + '.lastTimestamp', event.startTime * 1000, true);
        await this.setStateAsync(base + '.eventCount', ++count, true);
        await this.setStateAsync(base + '.lastEventId', event.key, true);
        history.push(event);
        await this.setStateAsync(base + '.history', JSON.stringify(history.slice(-1000)), true);
      }
      const request = Number((await this.getStateAsync(base + '.requestSnapshot'))?.val ?? 0);
      const target = request > 0 ? Math.floor(request > 1e12 ? request / 1000 : request) : fresh[fresh.length - 1]?.startTime;
      if (target && Number.isSafeInteger(target)) {
        if (request > 0) await this.setStateAsync(base + '.requestSnapshot', 0, true);
        await this.setStateAsync(base + '.snapshotRequestedTimestamp', target * 1000, true);
        await this.setStateAsync(base + '.snapshotStatus', 'loading', true);
        try {
          const image = await this.deviceObjects[deviceId].getRecordingSnapshot(target);
          await this.setStateAsync(base + '.lastImage', image.toString('base64'), true);
          await this.setStateAsync(base + '.lastImageTimestamp', target * 1000, true);
          await this.setStateAsync(base + '.lastImageEventId', JSON.stringify([deviceId, target]), true);
          const matching = catalog.filter(e => e.startTime === target);
          await this.setStateAsync(base + '.lastImageFaceIds', JSON.stringify([...new Set(matching.map(e => e.faceId))]), true);
          await this.setStateAsync(base + '.lastImagePreview', '<img alt="Tapo event image" style="max-width:100%;height:auto" src="data:image/jpeg;base64,' + image.toString('base64') + '">', true);
          await this.setStateAsync(base + '.snapshotSupported', true, true);
          await this.setStateAsync(base + '.snapshotError', '', true);
          await this.setStateAsync(base + '.snapshotStatus', 'success', true);
        } catch (error) {
          await this.setStateAsync(base + '.snapshotError', error instanceof Error ? error.message : String(error), true);
          await this.setStateAsync(base + '.snapshotStatus', 'error', true);
        }
      }
      await this.processPendingEventFrame(deviceId, catalog);
      // Persist individual JPEGs in the ioBroker state database. Only one automatic
      // download per poll; event processing and event snapshots have priority.
      const validId = (id: string) => /^\d{1,20}$/.test(id);
      const validJpeg = (image: unknown) => typeof image === 'string' && image.startsWith('/9j/') && image.length <= 6 * 1024 * 1024;
      let index: Record<string, any> = {};
      try {
        const parsed = JSON.parse(String((await this.getStateAsync(base + '.faceImageCacheIndex'))?.val || '{}'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) index = parsed;
      } catch { /* recover a damaged index */ }
      const storeImage = async (id: string, image: string) => {
        if (!validId(id) || !validJpeg(image)) throw new Error('Invalid or oversized face JPEG');
        await this.setObjectNotExistsAsync(base + '.faceImages', {type:'channel',common:{name:'Cached face images'},native:{}});
        const path = base + '.faceImages.' + id;
        await this.setObjectNotExistsAsync(path, {type:'state',common:{name:'Face image '+id,type:'string',role:'text',read:true,write:false},native:{}});
        await this.setStateAsync(path,image,true);
        index[id] = {status:'success',updatedAt:Date.now()};
        await this.setStateAsync(base + '.faceImageCacheIndex',JSON.stringify(index),true);
      };
      // Migrate the last successfully downloaded image from older beta versions.
      const oldId = String((await this.getStateAsync(base + '.faceImageId'))?.val || '');
      if (validId(oldId) && !index[oldId] && (await this.getStateAsync(base + '.faceImageStatus'))?.val === 'success') {
        const oldImage = (await this.getStateAsync(base + '.faceImage'))?.val;
        if (typeof oldImage === 'string' && validJpeg(oldImage)) await storeImage(oldId,oldImage);
      }
      const ids = [...new Set<string>([...nativeFaces.map((f: any)=>String(f.face_id)),...catalog.map(e=>String(e.faceId)),...Object.keys(links),...Object.values(links)].filter(validId))].slice(0,100);
      const manualId = String((await this.getStateAsync(base + '.requestFaceImage'))?.val || '');
      const automatic = (await this.getStateAsync(base + '.autoFaceImages'))?.val === true;
      const isManual = validId(manualId);
      const candidate = isManual ? manualId : automatic && !target && !(await this.getStateAsync(base + '.requestEventVideo'))?.val ? ids.find(id=>index[id]?.status!=='success' && Number(index[id]?.retryAt || 0)<=Date.now()) : undefined;
      if (candidate) {
        if (isManual) {
          await this.setStateAsync(base + '.faceImageStatus','loading',true);
          await this.setStateAsync(base + '.faceImageError','',true);
          await this.setStateAsync(base + '.faceImageId',candidate,true);
          await this.setStateAsync(base + '.requestFaceImage','',true);
        }
        try {
          const image = (await this.deviceObjects[deviceId].getRecordingSnapshot(0,candidate)).toString('base64');
          await storeImage(candidate,image);
          if (isManual) {
            await this.setStateAsync(base + '.faceImage',image,true);
            await this.setStateAsync(base + '.faceImageStatus','success',true);
          }
        } catch (error) {
          const message = (error instanceof Error ? error.message : 'Face image request failed').slice(0,4000);
          // Keep an existing successful image if a refresh fails.
          if (index[candidate]?.status !== 'success') {
            const missing = /does not exist/i.test(message);
            index[candidate] = {status:missing?'missing':'error',updatedAt:Date.now(),retryAt:Date.now()+(missing?86400000:900000),error:message};
            await this.setStateAsync(base + '.faceImageCacheIndex',JSON.stringify(index),true);
          }
          if (isManual) {
            await this.setStateAsync(base + '.faceImageError',message,true);
            await this.setStateAsync(base + '.faceImageStatus','error',true);
          }
        }
      }
      const loaded = ids.filter(id=>index[id]?.status==='success').length;
      const unavailable = ids.filter(id=>index[id]?.status==='missing').length;
      const failed = ids.filter(id=>index[id]?.status==='error').length;
      await this.setStateChangedAsync(base + '.faceImageCacheProgress',JSON.stringify({total:ids.length,loaded,unavailable,failed,pending:ids.length-loaded-unavailable-failed,automatic}),true);
      await this.setStateChangedAsync(base + '.lastError', '', true);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('Face event processing: ' + message);
      await this.setStateAsync(base + '.lastError', message, true).catch(() => undefined);
    } finally {
      this.faceBusy.delete(deviceId);
      void this.schedulePendingEventFrame(deviceId).catch(() => undefined);
    }
  }

  async updateDevices(): Promise<void> {
    try {
      for (const deviceId in this.deviceObjects) {
        if (this.deviceObjects[deviceId].getStatus) {
          this.log.debug('Receive camera status');
          const status = await this.deviceObjects[deviceId].getStatus().catch((error: any) => {
            this.log.debug('Get camera Status failed: ' + (error?.message || error));
          });
          this.log.debug(JSON.stringify(status));
          if (status && Object.values(status).some((v) => v !== undefined)) {
            this.json2iob.parse(deviceId, status);
            const device = this.devices[deviceId];
            if (device) {
              const name = this.decodeDeviceName(device.alias, device.deviceName || deviceId);
              const obj = await this.getObjectAsync(deviceId);
              if (obj && obj.common.name !== name) await this.extendObjectAsync(deviceId, { common: { name } });
            }
            if (!this.deviceObjects[deviceId]._connected) {
              this.log.info('Reconnected to ' + this.deviceObjects[deviceId].ip);
            }
            this.deviceObjects[deviceId]._connected = true;
            this.setState(deviceId + '.connected', true, true);
          } else {
            if (this.deviceObjects[deviceId]._connected) {
              this.log.info('Connection lost to ' + this.deviceObjects[deviceId].ip);
            }
            this.deviceObjects[deviceId]._connected = false;
            this.setState(deviceId + '.connected', false, true);
            continue;
          }

          // Poll detection events (searchDetectionList)
          const events = await this.deviceObjects[deviceId].getDetectionEvents().catch((e: any) => {
            this.log.debug('getDetectionEvents not supported: ' + (e?.message || e));
          });
          if (events && events.length > 0) {
            const now = Math.floor(Date.now() / 1000);
            const lastEvent = events[events.length - 1];
            const active = now - (lastEvent.end_time || lastEvent.start_time) < 30;
            const reversed = [...events].reverse();
            await this.json2iob.parse(deviceId + '.detection', {
              active,
              eventCount: events.length,
              events: reversed,
            });
          } else if (events) {
            await this.json2iob.parse(deviceId + '.detection', {
              active: false,
              eventCount: 0,
            });
          }

          if (Array.isArray(events)) await this.processFaceEvents(deviceId, events);

          // Poll last alarm info
          const alarmInfo = await this.deviceObjects[deviceId].getLastAlarmInfo().catch((e: any) => {
            this.log.debug('getLastAlarmInfo not supported: ' + (e?.message || e));
          });
          if (alarmInfo) {
            await this.json2iob.parse(deviceId + '.alarmInfo', alarmInfo);
            // Best-effort doorbell ring fallback via alarm polling (UDP 20005 is the
            // primary path). Some doorbells surface a button press in the last-alarm
            // info; treat a fresh doorbell/button alarm_type as a ring. Best-effort:
            // the exact field is not documented, so keep this conservative.
            if (this.deviceObjects[deviceId].isDoorbell) {
              const at = String(alarmInfo.alarm_type ?? '').toLowerCase();
              const dbgKey = deviceId + '_lastAlarm';
              const marker = JSON.stringify({ at, t: alarmInfo.start_time ?? alarmInfo.alarm_time });
              if ((at.includes('doorbell') || at.includes('button') || at.includes('ring')) && (this as any)[dbgKey] !== marker) {
                (this as any)[dbgKey] = marker;
                this.fireRingEvent(deviceId);
              }
            }
          }

          // Poll alert event types (which detections trigger alarm)
          const alertTypes = await this.deviceObjects[deviceId].getAlertEventType().catch((e: any) => {
            this.log.debug('getAlertEventType not supported: ' + (e?.message || e));
          });
          if (alertTypes && alertTypes.length > 0) {
            const alertObj: Record<string, boolean> = {};
            for (const alertType of alertTypes) {
              if (alertType.name) {
                alertObj[alertType.name] = alertType.enabled === 'on';
              }
            }
            await this.json2iob.parse(deviceId + '.alertEventTypes', alertObj);
          }

          if (this.deviceObjects[deviceId].stok === undefined) {
            if (this.firstStart) {
              this.log.error('No stok found for: ' + deviceId + ' Ignore and remove the device until next restart');
              delete this.deviceObjects[deviceId];
            } else {
              this.log.info(
                'No stok found for: ' + deviceId + ' this means the device is offline or connection lost. No update or commands possible',
              );
              this.deviceObjects[deviceId]._connected = false;
              this.setState(deviceId + '.connected', false, true);
            }
          }
          continue;
        }
        if (!this.deviceObjects[deviceId]._connected) {
          this.log.debug('Device ' + deviceId + ' not connected, trying reconnect...');
          try {
            await this.deviceObjects[deviceId].reAuthenticate();
          } catch {
            this.log.debug('Reconnect failed for ' + this.deviceObjects[deviceId].ip);
            continue;
          }
        }

        this.deviceObjects[deviceId]
          .getDeviceInfo(true)
          .then(async (sysInfo: any) => {
            this.log.debug(JSON.stringify(sysInfo));
            if (!sysInfo || sysInfo.name === 'Error' || sysInfo.request) {
              this.log.debug('Malformed response sysinfo');
              // this.log.error(JSON.stringify(sysInfo));
              return;
            }
            if (!this.deviceObjects[deviceId]._connected) {
              this.log.info('Reconnected to ' + this.deviceObjects[deviceId].ip);
            }
            this.deviceObjects[deviceId]._connected = true;
            await this.setState(deviceId + '.connected', true, true);
            await this.json2iob.parse(deviceId, sysInfo);
            if (String(sysInfo.type || '').includes('HUB')) {
              const childList = await this.deviceObjects[deviceId].getChildDevices();
              if (childList && Number(childList.error_code) === 0) {
                await this.json2iob.parse(deviceId + '.childlist', childList);
                await this.createChildRemotes(deviceId, childList);
              }
            }
            if (this.deviceObjects[deviceId].getEnergyUsage) {
              this.log.debug('Receive energy usage');
              const energyUsage = await this.deviceObjects[deviceId].getEnergyUsage();
              this.log.debug(JSON.stringify(energyUsage));
              if (energyUsage.request) {
                this.log.error('Malformed response getEnergyUsage');
                this.log.error(JSON.stringify(energyUsage));
                return;
              }
              await this.json2iob.parse(deviceId, energyUsage);
              const power_usage = this.deviceObjects[deviceId].getPowerConsumption();
              if (power_usage.request) {
                this.log.error('Malformed response getPowerConsumption');
                this.log.error(JSON.stringify(power_usage));
                return;
              }
              await this.json2iob.parse(deviceId, power_usage);
              // Emeter data (voltage, current) - may not be supported on all devices
              if (this.deviceObjects[deviceId].getEmeterData) {
                const emeterData = await this.deviceObjects[deviceId].getEmeterData().catch((e: any) => {
                  this.log.debug('get_emeter_data not supported: ' + (e?.message || e));
                });
                if (emeterData && !emeterData.request) {
                  await this.json2iob.parse(deviceId, emeterData);
                }
              }
            }
          })
          .catch((error: any) => {
            this.log.debug(`Get Device Info failed for ${deviceId} - ${error}`);
            if (this.deviceObjects[deviceId]._connected) {
              this.log.info('Connection lost to ' + this.deviceObjects[deviceId].ip);
            }
            this.deviceObjects[deviceId]._connected = false;
            this.setState(deviceId + '.connected', false, true);
          });
      }
      this.log.debug('Update done');
    } catch (error: any) {
      this.log.warn(error);
    }
  }

  async setDeviceConnected(deviceId: string, connected: boolean): Promise<void> {
    this.deviceObjects[deviceId]._connected = connected;
    await this.setState(deviceId + '.connected', connected, true);
  }

  private decodeDeviceName(value: unknown, fallback: string): string {
    if (typeof value !== 'string' || !value.trim()) return fallback;
    if (!this.isBase64(value)) return value;
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    // Plain aliases such as Nord and Sued can also be syntactically valid base64.
    if (!decoded.trim() || /[\u0000-\u001f\u007f-\u009f\ufffd]/u.test(decoded)) return value;
    return decoded;
  }

  isBase64(str: string): boolean {
    if (str === '' || str.trim() === '') {
      return false;
    }
    try {
      const strWithoutPadding = str.replace(/=*$/, '');
      return btoa(atob(strWithoutPadding)) === strWithoutPadding || btoa(atob(str)) === str;
    } catch (err) {
      return false;
    }
  }
  async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  async refreshToken(): Promise<void> {
    this.log.debug('Refresh token');
  }
  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   */
  private onUnload(callback: () => void): void {
    this.eventFrameStopping = true;
    for (const timer of this.eventFrameTimers.values()) clearTimeout(timer);
    this.eventFrameTimers.clear();
    for(const key of this.temporaryVideos.keys())this.clearTemporaryVideo(key);
    try {
      this.setState('info.connection', false, true);
      this.refreshTimeout && clearTimeout(this.refreshTimeout);
      this.reLoginTimeout && clearTimeout(this.reLoginTimeout);
      this.refreshTokenTimeout && clearTimeout(this.refreshTokenTimeout);
      this.updateInterval && clearInterval(this.updateInterval);
      this.refreshTokenInterval && clearInterval(this.refreshTokenInterval);
      DoorbellMonitor.closeAll();
      for (const t of Object.values(this.ringTimeouts)) {
        clearTimeout(t);
      }

      callback();
    } catch (e) {
      callback();
    }
  }

  /**
   * Is called if a subscribed state changes
   */
  private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
    if (state) {
      if (!state.ack) {
        const deviceId = id.split('.')[2];
        const command = id.split('.')[4];
        if (id.split('.')[3] === 'faceRecognition' && command === 'requestEventVideo' && state.val) {
          await this.schedulePendingEventFrame(deviceId);
          return;
        }
        if (id.split('.')[3] === 'childremote') {
          await this.handleChildRemote(deviceId, id.split('.')[4], id.split('.')[5], state);
          return;
        }
        if (id.split('.')[3] !== 'remote') {
          return;
        }

        if (command === 'refresh') {
          if (this.deviceObjects[deviceId].getStatus) {
            this.deviceObjects[deviceId]
              .getStatus()
              .then((status: any) => {
                this.log.debug(JSON.stringify(status));
                this.json2iob.parse(deviceId, status);
              })
              .catch((error: any) => {
                this.log.debug(`Get camera status failed for ${deviceId} - ${error}`);
              });
          } else {
            this.deviceObjects[deviceId]
              .getDeviceInfo(true)
              .then((sysInfo: any) => {
                this.log.debug(JSON.stringify(sysInfo));
                this.json2iob.parse(deviceId, sysInfo);
              })
              .catch((error: any) => {
                this.log.debug(`Get Device Info failed for ${deviceId} - ${error}`);
                if (this.deviceObjects[deviceId]._connected) {
                  this.log.info('Connection lost to ' + this.deviceObjects[deviceId].ip);
                }
                this.deviceObjects[deviceId]._connected = false;
                this.setState(deviceId + '.connected', false, true);
              });
          }
          return;
        }
        try {
          const cameraCommands: { [key: string]: string } = {
            setAlertConfig: 'alarm',
            setLensMaskConfig: 'eyes',
            setLedStatus: 'led',
            setMsgPushConfig: 'notifications',
            setDetectionConfig: 'motionDetection',
            setAutoTrackTarget: 'autoTrack',
            setPersonDetection: 'personDetection',
            setVehicleDetection: 'vehicleDetection',
            setPetDetection: 'petDetection',
            setBabyCryDetection: 'babyCryDetection',
            setBarkDetection: 'barkDetection',
            setMeowDetection: 'meowDetection',
            setGlassBreakDetection: 'glassBreakDetection',
            setTamperDetection: 'tamperDetection',
            setLineCrossingDetection: 'lineCrossingDetection',
            setImageFlipVertical: 'imageFlip',
            setLensDistortionCorrection: 'ldc',
            setRecordAudio: 'recordAudio',
            setAutoUpgrade: 'autoUpgrade',
          };
          if (this.deviceObjects[deviceId] && (this.deviceObjects[deviceId][command] || cameraCommands[command])) {
            let result;
            if (cameraCommands[command]) {
              result = await this.deviceObjects[deviceId].setStatus(cameraCommands[command], state.val);
            } else if (command === 'setColor' || command === 'moveMotor' || command === 'setPowerStateChild') {
              const valueSplit = String(state.val).replace(' ', '').split(',');
              result = await this.deviceObjects[deviceId][command](valueSplit[0], valueSplit[1]);
            } else {
              result = await this.deviceObjects[deviceId][command](state.val);
            }
            this.log.info(
              command + ' was set to : ' + state.val + ' for device ' + deviceId + ' was successful: ' + JSON.stringify(result),
            );
            // Refresh the published preset list after it was changed.
            if ((command === 'savePreset' || command === 'deletePreset') && this.deviceObjects[deviceId].getPresets) {
              try {
                const presets = await this.deviceObjects[deviceId].getPresets();
                await this.json2iob.parse(deviceId + '.presets', presets || {});
              } catch (e: any) {
                this.log.debug(`getPresets refresh failed for ${deviceId}: ${e?.message || e}`);
              }
            }
            this.refreshTimeout && clearTimeout(this.refreshTimeout);
            this.refreshTimeout = setTimeout(async () => {
              this.updateDevices();
            }, 2 * 1000);
          } else {
            if (this.deviceObjects[deviceId]) {
              this.log.error(`Device ${deviceId} has no command ${command}`);
            } else {
              this.log.error(`Device ${deviceId} not found`);
            }
          }
        } catch (error: any) {
          this.log.error(error);
        }
      } else {
        const resultDict: { [key: string]: string } = {
          device_on: 'setPowerState',
          eyes: 'setLensMaskConfig',
          alarm: 'setAlertConfig',
          led: 'setLedStatus',
          notifications: 'setMsgPushConfig',
          motionDetection: 'setDetectionConfig',
          autoTrack: 'setAutoTrackTarget',
          personDetection: 'setPersonDetection',
          vehicleDetection: 'setVehicleDetection',
          petDetection: 'setPetDetection',
          babyCryDetection: 'setBabyCryDetection',
          barkDetection: 'setBarkDetection',
          meowDetection: 'setMeowDetection',
          glassBreakDetection: 'setGlassBreakDetection',
          tamperDetection: 'setTamperDetection',
          lineCrossingDetection: 'setLineCrossingDetection',
          imageFlip: 'setImageFlipVertical',
          ldc: 'setLensDistortionCorrection',
          recordAudio: 'setRecordAudio',
          autoUpgrade: 'setAutoUpgrade',
        };
        const idArray = id.split('.');
        const stateName = idArray[idArray.length - 1];
        const deviceId = id.split('.')[2];
        if (resultDict[stateName]) {
          const remoteState = deviceId + '.remote.' + resultDict[stateName];
          const val = typeof state.val === 'string' ? state.val === 'true' || state.val === 'on' : state.val;
          await this.setState(remoteState, val, true);
        }
      }
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Tapo(options);
} else {
  // otherwise start the instance directly
  (() => new Tapo())();
}
