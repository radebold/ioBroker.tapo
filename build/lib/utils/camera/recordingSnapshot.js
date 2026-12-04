// Experimental Tapo SD recording thumbnail transport. No live snapshot fallback.
// Protocol reference: https://github.com/JurajNyiri/pytapo/tree/master/pytapo/media_stream
const net = require('node:net');
const crypto = require('node:crypto');
const hash = (algorithm, value) => crypto.createHash(algorithm).update(value).digest('hex');
const fields = value => Object.fromEntries([...String(value || '').matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g)].map(m => [m[1], m[2] ?? m[3]]));
function headers(text) {
  return Object.fromEntries(text.split('\r\n').filter(l => l.includes(':')).map(l => {
    const i = l.indexOf(':'); return [l.slice(0,i).trim().toLowerCase(), l.slice(i+1).trim()];
  }));
}
function recordingSnapshot(host, password, clientId, startTime, forceMd5 = false, faceId = '', endTime = 0) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host, port:8800});
    const boundary = '--client-stream-boundary--';
    let buffer = Buffer.alloc(0), phase = 0, done = false, hashed, key, iv, deviceBoundary, part, session;
    const seq = crypto.randomInt(1000,32768);
    // Face downloads use their own acknowledgement protocol, not video stream_sequence.
    let receivedBytes = 0, afterResponseBytes = 0, faceResponseSeen = false;
    let faceImageEnded = false, completeFaceImage;
    let jpeg = Buffer.alloc(0), jpegParts = 0, diagnostic = '';
    const trace = [];
    const video = endTime > startTime && !faceId, chunks = []; let videoBytes = 0;
    const note = value => { if(faceId && trace.length < 24) trace.push(String(value).slice(0,300)); };
    const timer = setTimeout(() => faceId && faceImageEnded && completeFaceImage ? finish(null,completeFaceImage) : finish(new Error('Media snapshot timeout'+(diagnostic?' ('+diagnostic+')':''))), video ? 90000 : 12000);
    function finish(error, image) {
      if (done) return; done = true; clearTimeout(timer); socket.destroy();
      if (error) reject(faceId ? new Error(error.message + ' | phase=' + phase + ' | rx='+receivedBytes+' | rxAfterResponse='+afterResponseBytes+' | buffered='+buffer.length+' | ' + trace.join(' ; ')) : error); else resolve(image);
    }
    // Tapo APK: classes6.dex v61/b.m0, v61/b.n0 and m61/f.b.
    function acknowledgeFace(sid, imageEnded = false) {
      if (!imageEnded && !/^\d{1,20}$/.test(String(sid || ''))) throw new Error('Invalid face download session');
      const body = JSON.stringify({type:'notification',params:imageEnded?{event_type:'ack_receive',status:'success'}:{event_type:'ack_receive',error_code:0}});
      socket.write('--'+boundary+'\r\nContent-Type: application/json\r\n'+(imageEnded?'':'X-Session-Id: '+sid+'\r\n')+'Content-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body+'\r\n');
      note(imageEnded?'ACK image_ended success':'ACK ack_receive error_code=0');
    }
    function send(auth) {
      socket.write('POST /stream HTTP/1.1\r\nContent-Type: multipart/mixed;boundary='+boundary+'\r\nConnection: keep-alive\r\nContent-Length: -1\r\n'+(auth?'Authorization: '+auth+'\r\n':'')+'\r\n');
    }
    socket.on('connect', () => send());
    socket.on('error', e => finish(e));
    socket.on('close', () => faceId && faceImageEnded && completeFaceImage ? finish(null,completeFaceImage) : finish(new Error('Media connection closed before JPEG')));
    socket.on('data', chunk => {
      if(done) return;
      receivedBytes += chunk.length;
      if(faceResponseSeen) afterResponseBytes += chunk.length;
      try {
        buffer = Buffer.concat([buffer,chunk]);
        if(buffer.length > 8*1024*1024) throw new Error('Media buffer limit exceeded');
        while (!done) {
          if(phase < 2) {
            const end = buffer.indexOf('\r\n\r\n'); if(end<0) return;
            const text = buffer.subarray(0,end).toString(); buffer=buffer.subarray(end+4);
            const h=headers(text); const code=Number(text.match(/HTTP\/\d\.\d\s+(\d+)/)?.[1]);
            note('HTTP '+code+' phase='+phase);
            if(phase===0) {
              if(code!==401) throw new Error('Unexpected media challenge status '+code);
              const a=fields(h['www-authenticate']);
              if(!a.realm||!a.nonce) throw new Error('Invalid media digest challenge');
              hashed=hash(!forceMd5&&a.encrypt_type==='3'?'sha256':'md5',password).toUpperCase();
              const nc='00000001',cnonce=crypto.randomBytes(24).toString('hex');
              const response=hash('md5',[hash('md5','admin:'+a.realm+':'+hashed),a.nonce,nc,cnonce,'auth',hash('md5','POST:/stream')].join(':'));
              phase=1;
              send('Digest username="admin",realm="'+a.realm+'",uri="/stream",algorithm=MD5,nonce="'+a.nonce+'",nc='+nc+',cnonce="'+cnonce+'",qop=auth,response="'+response+'",opaque="'+(a.opaque||'')+'"');
            } else {
              if(code!==200) throw new Error('Media authentication HTTP '+code);
              const a=fields(h['key-exchange']);
              if(!a.nonce||!a.username||a.username==='none') throw new Error('Unsupported media key exchange');
              key=crypto.createHash('md5').update(a.nonce+':'+hashed).digest();
              iv=crypto.createHash('md5').update(a.username+':'+a.nonce).digest();
              deviceBoundary=Buffer.from(fields(h['content-type']).boundary||'--device-stream-boundary--');
              const payload=JSON.stringify({type:'request',seq,params:faceId?{method:'get',image:{type:'get_face',face_id:[String(faceId)]}}:{download:{client_id:clientId,channels:[0],media_type:video?0:2,start_time:String(startTime),...(video?{end_time:String(endTime)}:{}),player_id:crypto.randomUUID()},method:'get'}});
              socket.write('--'+boundary+'\r\nContent-Type: application/json\r\nContent-Length: '+Buffer.byteLength(payload)+'\r\n'+(faceId?'':'X-Data-Window-Size: 50\r\n')+'\r\n'+payload+'\r\n');
              note('get_face request sent');
              phase=2;
            }
          } else {
            if(!part) {
              const i=buffer.indexOf(deviceBoundary); if(i<0) return;
              const end=buffer.indexOf('\r\n\r\n',i+deviceBoundary.length); if(end<0)return;
              part=headers(buffer.subarray(i+deviceBoundary.length,end).toString());
              buffer=buffer.subarray(end+4);
            }
            const n=Number(part['content-length']);
            if(!Number.isSafeInteger(n)||n<0||n>4*1024*1024)throw new Error('Invalid media part length');
            if(buffer.length<n)return;
            let data=buffer.subarray(0,n);buffer=buffer.subarray(n);
            const h=part;part=undefined;
            const mime=String(h['content-type']||'').split(';')[0].trim().toLowerCase();
            note('part '+mime.replace(/[^a-z0-9/+.\-]/g,'')+' bytes='+n+' encrypted='+String(h['x-if-encrypt']==='1')+' dataSeq='+(/^[0-9]+$/.test(String(h['x-data-sequence']||''))?h['x-data-sequence']:'none'));
            if(h['x-if-encrypt']==='1'){
              const d=crypto.createDecipheriv('aes-128-cbc',key,iv);data=Buffer.concat([d.update(data),d.final()]);
            }
            if(h['content-type']?.startsWith('application/json')){
              const j=JSON.parse(data.toString());
              if(faceId){
                const p=j.params||j.result||{};
                const safe={seqMatches:j.seq===seq,keys:Object.keys(p).slice(0,20),error_code:typeof p.error_code==='number'?p.error_code:undefined,processed_len:p.processed_len===null?null:typeof p.processed_len==='number'?p.processed_len:typeof p.processed_len==='string'&&/^\d{1,15}$/.test(p.processed_len)?p.processed_len:undefined,processed_len_type:typeof p.processed_len,face_status:Array.isArray(p.face_status)?p.face_status.slice(0,8).map(v=>String(v).replace(/[^a-zA-Z0-9_\-]/g,'').slice(0,40)):undefined,hasSession:p.session_id!=null};
                note('JSON '+JSON.stringify(safe));
              }
              if(j.seq===seq&&j.params?.session_id!=null)session=String(j.params.session_id);
              if(j.seq===seq&&j.params?.error_code)throw new Error('Media request error '+j.params.error_code);
              if(faceId && j.seq===seq && Number(j.params?.error_code)===0 && !faceResponseSeen){
                if(!session)throw new Error('Face download response has no session');
                if(!Array.isArray(j.params?.face_status)||j.params.face_status[0]!=='exist')throw new Error('Requested face image does not exist');
                faceResponseSeen=true;afterResponseBytes+=buffer.length;
                acknowledgeFace(session);
              }
              if(j.params?.event_type==='stream_status'){
                const status=j.params.status;
                if(faceId)note('stream_status '+String(status||'').replace(/[^a-zA-Z0-9_-]/g,'').slice(0,40));
                if(faceId && status==='image_ended'){
                  if(!faceResponseSeen || (h['x-session-id'] && h['x-session-id']!==session))continue;
                  if(j.params.face_id!=null && String(j.params.face_id)!==String(faceId))throw new Error('Face image ID mismatch');
                  if(!completeFaceImage)throw new Error('image_ended without complete JPEG ('+diagnostic+')');
                  if(!faceImageEnded){faceImageEnded=true;acknowledgeFace(session,true);}
                }
                if(status==='finished'){
                  if(video && videoBytes>0)finish(null,Buffer.concat(chunks,videoBytes));
                  else if(faceId && completeFaceImage && faceImageEnded)finish(null,completeFaceImage);
                  else throw new Error('No complete stored JPEG ('+diagnostic+')');
                }
              }
            } else if(video && mime==='video/mp2t'){
              if(session && h['x-session-id'] && h['x-session-id']!==session)continue;
              videoBytes+=data.length;if(videoBytes>32*1024*1024)throw new Error('Video exceeds 32 MiB limit');
              chunks.push(data);
              const sequence=Number(h['x-data-sequence']),sid=h['x-session-id']||session;
              if(sid && Number.isSafeInteger(sequence) && sequence>0 && sequence%50===0){
                const body=JSON.stringify({type:'notification',params:{event_type:'stream_sequence'}});
                socket.write('--'+boundary+'\r\nContent-Type: application/json\r\nX-Session-Id: '+sid+'\r\nX-Data-Received: '+sequence+'\r\nContent-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body+'\r\n');
              }
            } else if(!video && (h['content-type']?.startsWith('image/jpeg') || (faceId && mime==='application/octet-stream' && (jpeg.length>0 || data.indexOf(Buffer.from([255,216]))>=0)))){
              if(session && h['x-session-id'] && h['x-session-id']!==session)continue;
              if(faceId && (!faceResponseSeen || faceImageEnded))continue;
              jpegParts++;
              if(jpeg.length+data.length>4*1024*1024)throw new Error('JPEG size limit exceeded');
              jpeg=Buffer.concat([jpeg,data]);
              const start=jpeg.indexOf(Buffer.from([255,216]));
              const end=start>=0?jpeg.indexOf(Buffer.from([255,217]),start+2):-1;
              diagnostic='parts='+jpegParts+', bytes='+jpeg.length+', encrypted='+String(h['x-if-encrypt']||'0')+', SOI='+start+', EOI='+end;
              if(start>=0&&end>start){if(faceId)completeFaceImage=jpeg.subarray(start,end+2);else finish(null,jpeg.subarray(start,end+2));}
            }
          }
        }
      } catch(e){finish(e);}
    });
  });
}
module.exports={recordingSnapshot};
