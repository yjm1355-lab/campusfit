// tryon.js — CampusFit 실시간 상의 피팅
// 기존 캠퍼스핏의 포즈 추적기와 카메라를 그대로 사용합니다.
(() => {
  'use strict';

  if (typeof drawOutfit !== 'function' ||
      typeof frame !== 'function' ||
      !document.getElementById('camDialog')) {
    console.warn('CampusFit: 카메라 기능이 있는 index.html이 필요합니다.');
    return;
  }

  const oldDraw = drawOutfit;
  const dialog = document.getElementById('camDialog');
  const sizeInput = document.getElementById('camSize');

  // 카메라 창 안에 실제 조절 UI 추가
  const panel = document.createElement('details');
  panel.style.cssText =
    'margin:10px 0;padding:10px;border:1px solid #ddd;border-radius:10px';
  panel.innerHTML = `
    <summary>가상 착용 조절</summary>

    <label for="fitSleeve">상의 소매</label>
    <select id="fitSleeve">
      <option value="short">반팔</option>
      <option value="long">긴팔</option>
    </select>

    <label for="fitLength">옷 길이</label>
    <input id="fitLength" type="range" min="75" max="135" value="100">

    <label for="fitBg">사진 배경 처리</label>
    <select id="fitBg">
      <option value="auto">단색 배경 제거 시도</option>
      <option value="off">원본 사용 · 투명 PNG 권장</option>
    </select>

    <small>
      정면에서 소매를 양옆으로 펼쳐 찍은 상의에 맞춰져 있어요.
      흰 옷이 흰 배경에 섞여 지워지면 ‘원본 사용’을 선택하세요.
    </small>
  `;
  sizeInput.insertAdjacentElement('afterend', panel);

  const sleeve = document.getElementById('fitSleeve');
  const lengthSlider = document.getElementById('fitLength');
  const bgSelect = document.getElementById('fitBg');

  let lastItem = null;
  let imageKey = null;
  let texture = null;
  let smooth = new Map();
  let lastSeen = 0;

  dialog.addEventListener('close', () => {
    smooth.clear();
    lastSeen = 0;
    lastItem = null;
    imageKey = null;
    texture = null;
  });

  const P = (x, y) => ({x, y});
  const mix = (a, b, t) =>
    P(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
  const add = (a, b) => P(a.x+b.x, a.y+b.y);
  const sub = (a, b) => P(a.x-b.x, a.y-b.y);
  const mul = (a, k) => P(a.x*k, a.y*k);
  const dist = (a, b) => Math.hypot(a.x-b.x, a.y-b.y);
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  function unit(v) {
    const len = Math.hypot(v.x, v.y) || 1;
    return P(v.x/len, v.y/len);
  }

  function stable(id, p) {
    const prev = smooth.get(id);
    if (!prev) {
      smooth.set(id, p);
      return p;
    }
    // 작은 검출 오차는 줄이고, 실제로 크게 움직이면 빠르게 따라감.
    const k = clamp(dist(prev, p) / (live.width * .08), .38, .92);
    const next = mix(prev, p, k);
    smooth.set(id, next);
    return next;
  }

  function landmark(i) {
    const v = points?.[i];
    if (!v || !Number.isFinite(v.x) || !Number.isFinite(v.y) ||
        (v.visibility ?? 1) < .45) return null;
    return stable(i, P(v.x * live.width, v.y * live.height));
  }

  // 단색 배경 사진: 테두리와 연결된 유사 색상만 투명하게 처리.
  // 이미 투명한 사진에는 배경 제거를 다시 적용하지 않음.
  function makeTexture(img, removeBg) {
    const cv = document.createElement('canvas');
    const k = Math.min(1, 480 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = cv.width = Math.max(2, Math.round(img.naturalWidth*k));
    const h = cv.height = Math.max(2, Math.round(img.naturalHeight*k));
    const g = cv.getContext('2d', {willReadFrequently:true});
    g.drawImage(img, 0, 0, w, h);

    const pixels = g.getImageData(0, 0, w, h);
    const d = pixels.data;
    let alphaCount = 0;
    for (let i=3; i<d.length; i+=4) if (d[i]<32) alphaCount++;

    if (removeBg && alphaCount < w*h*.01) {
      const corners = [0, w-1, (h-1)*w, w*h-1]
        .map(i => [d[i*4], d[i*4+1], d[i*4+2]]);
      const delta = (a,b) =>
        Math.max(Math.abs(a[0]-b[0]), Math.abs(a[1]-b[1]), Math.abs(a[2]-b[2]));
      // 최소 3개 모서리가 비슷한 배경일 때만 제거를 시도.
      const group = corners.map(a=>corners.filter(b=>delta(a,b)<36))
        .sort((a,b)=>b.length-a.length)[0];
      if (group.length >= 3) {
        const bg = [0,1,2].map(j=>group.reduce((s,a)=>s+a[j],0)/group.length);
        const seen = new Uint8Array(w*h);
        const queue = new Int32Array(w*h);
        let start=0, end=0;
        function visit(i) {
          if (seen[i]) return;
          seen[i]=1;
          const j=i*4;
          if (Math.max(Math.abs(d[j]-bg[0]), Math.abs(d[j+1]-bg[1]),
                Math.abs(d[j+2]-bg[2])) > 43) return;
          queue[end++]=i;
        }
        for (let x=0;x<w;x++) {visit(x);visit((h-1)*w+x);}
        for (let y=0;y<h;y++) {visit(y*w);visit(y*w+w-1);}
        while(start<end) {
          const i=queue[start++], x=i%w, y=Math.floor(i/w);
          if(x)visit(i-1); if(x<w-1)visit(i+1);
          if(y)visit(i-w); if(y<h-1)visit(i+w);
        }
        // 옷까지 거의 다 지웠다면 원본을 유지.
        if(end>w*h*.035 && end<w*h*.87) {
          for(let i=0;i<end;i++) d[queue[i]*4+3]=0;
          g.putImageData(pixels,0,0);
        }
      }
    }

    // 투명한 여백 제거: 등록 사진 속 옷 크기가 달라도 몸에 맞추기 위함.
    let x0=w, y0=h, x1=-1, y1=-1;
    for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
      if(d[(y*w+x)*4+3]<40) continue;
      x0=Math.min(x0,x);x1=Math.max(x1,x);
      y0=Math.min(y0,y);y1=Math.max(y1,y);
    }
    if(x1<=x0 || y1<=y0) return cv;
    const cut=document.createElement('canvas');
    cut.width=x1-x0+1; cut.height=y1-y0+1;
    cut.getContext('2d').drawImage(cv,x0,y0,cut.width,cut.height,
      0,0,cut.width,cut.height);
    return cut;
  }

  // 사진의 삼각형 한 조각을 현재 몸 위치의 삼각형으로 변형해 그림.
  function tri(im, s, t) {
    const [a,b,c]=s, [u,v,w]=t;
    const det=(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
    if(Math.abs(det)<.001) return;
    const A=((v.x-u.x)*(c.y-a.y)-(w.x-u.x)*(b.y-a.y))/det;
    const C=((b.x-a.x)*(w.x-u.x)-(c.x-a.x)*(v.x-u.x))/det;
    const B=((v.y-u.y)*(c.y-a.y)-(w.y-u.y)*(b.y-a.y))/det;
    const D=((b.x-a.x)*(w.y-u.y)-(c.x-a.x)*(v.y-u.y))/det;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(u.x,u.y);ctx.lineTo(v.x,v.y);ctx.lineTo(w.x,w.y);
    ctx.closePath();ctx.clip();
    ctx.transform(A,B,C,D,u.x-A*a.x-C*a.y,u.y-B*a.x-D*a.y);
    ctx.drawImage(im,0,0);
    ctx.restore();
  }

  function quad(im, source, dest) {
    const s=source.map(([x,y])=>P(x*im.width,y*im.height));
    tri(im,[s[0],s[1],s[2]],[dest[0],dest[1],dest[2]]);
    tri(im,[s[0],s[2],s[3]],[dest[0],dest[2],dest[3]]);
  }

  function plainTexture(color) {
    const cv=document.createElement('canvas');
    cv.width=240;cv.height=200;
    const g=cv.getContext('2d');
    g.fillStyle=color;
    g.beginPath();
    const outline=[
      [.38,.02],[.28,.05],[0,.13],[.02,.33],[.28,.27],
      [.28,.99],[.72,.99],[.72,.27],[.98,.33],[1,.13],
      [.72,.05],[.62,.02]
    ];
    outline.forEach(([x,y],i)=>i?g.lineTo(x*240,y*200):g.moveTo(x*240,y*200));
    g.quadraticCurveTo(120,30,.38*240,.02*200);
    g.closePath();g.fill();
    return cv;
  }

  function syncTexture(c) {
    if (lastItem !== c.id) {
      lastItem=c.id;
      sleeve.value=/반팔|티셔츠/.test(c.name)&&!/긴팔/.test(c.name)
        ?'short':/니트|후드|맨투맨|긴팔|터틀넥/.test(c.name)||c.thickness>1
        ?'long':'short';
      lengthSlider.value=100;
    }
    const img=overlayImage;
    const key=[c.id,bgSelect.value,img?'photo':'plain'].join(':');
    if(key===imageKey && texture)return;
    texture=img?makeTexture(img,bgSelect.value==='auto'):
      plainTexture(COLOR[c.color]||'#7d8799');
    imageKey=key;
  }

  // 화면에서 왼쪽/오른쪽에 보이는 팔별로 상완·하완을 따로 변형.
  function arm(im, side, shoulder, elbow, wrist, span, down, long) {
    const sign=side==='left'?-1:1;
    const fallback=P(sign*.26,.97);
    const e=elbow||add(shoulder,mul(fallback,span*.63));
    const w=wrist||add(e,mul(fallback,span*.55));
    const mid=long?e:mix(shoulder,e,.58);
    const tip=long?mix(e,w,.94):mid;

    // 팔 축에 수직인 방향. 좌우 팔 모두 동일한 사진 가장자리를 위로 유지.
    function section(center, direction, half) {
      let n=unit(P(-direction.y,direction.x));
      if(n.x*sign<0)n=mul(n,-1);
      return [add(center,mul(n,half)),sub(center,mul(n,half))];
    }
    const start=[sub(shoulder,mul(down,span*.09)),add(shoulder,mul(down,span*.18))];
    const end=section(tip,sub(tip,long?e:shoulder),span*(long?.075:.125));
    const sx=side==='left'?.285:.715, ex=side==='left'?.008:.992;
    if(!long){
      quad(im,[[sx,.045],[ex,.10],[ex,.34],[sx,.29]],
              [start[0],end[0],end[1],start[1]]);
      return;
    }
    const bend=section(e,sub(w,shoulder),span*.098);
    const mx=(sx+ex)/2;
    quad(im,[[sx,.045],[mx,.07],[mx,.31],[sx,.29]],
            [start[0],bend[0],bend[1],start[1]]);
    quad(im,[[mx,.07],[ex,.10],[ex,.34],[mx,.31]],
            [bend[0],end[0],end[1],bend[1]]);
  }

  function accessories(head, eyeSpan, angle) {
    const ac=cloth(look?.acc);
    if(!head||!ac||!['hat','glasses'].includes(ac.kind))return;
    const s=Math.max(8,eyeSpan);
    ctx.save();ctx.translate(head.x,head.y);ctx.rotate(angle);
    ctx.fillStyle=ctx.strokeStyle=COLOR[ac.color]||'#333';
    if(ac.kind==='hat'){
      ctx.beginPath();ctx.ellipse(0,-s*.95,s*1.22,s*.8,0,Math.PI,2*Math.PI);
      ctx.fill();ctx.fillRect(-s*1.28,-s,s*2.56,s*.15);
    }else{
      ctx.lineWidth=Math.max(2,s*.08);
      for(const sign of [-1,1]){
        ctx.beginPath();ctx.ellipse(sign*s*.45,0,s*.38,s*.24,0,0,2*Math.PI);
        ctx.stroke();
      }
      ctx.beginPath();ctx.moveTo(-s*.08,0);ctx.lineTo(s*.08,0);ctx.stroke();
    }
    ctx.restore();
  }

  // 기존 카메라 루프와 연결. 스트림을 추가로 열거나 영상을 업로드하지 않음.
  drawOutfit=function(x,y,w,h,angle,head,eyes) {
    const c=cloth(look?.top);
    if(!c || manual || !points) {
      smooth.clear();
      return oldDraw(x,y,w,h,angle,head,eyes);
    }

    const t=performance.now();
    if(t-lastSeen>450)smooth.clear();
    lastSeen=t;

    const a=landmark(11), b=landmark(12);
    if(!a||!b)return oldDraw(x,y,w,h,angle,head,eyes);

    // 좌우 반전은 기존 화면 CSS가 담당. 계산은 원본 영상 좌표로 통일.
    const leftIdx=a.x<=b.x?11:12, rightIdx=leftIdx===11?12:11;
    const L=leftIdx===11?a:b, R=rightIdx===12?b:a;
    const span=dist(L,R);
    if(span<12)return;
    syncTexture(c);

    const axis=unit(sub(R,L));
    const down=P(-axis.y,axis.x);
    const mid=mix(L,R,.5);
    const scale=Number(sizeInput.value)/100;
    const long=sleeve.value==='long';

    const left=add(mid,mul(sub(L,mid),scale));
    const right=add(mid,mul(sub(R,mid),scale));
    const leftHip=landmark(leftIdx+12);
    const rightHip=landmark(rightIdx+12);

    // 골반이 화면 밖이면 어깨너비를 기준으로 길이를 추정.
    let hip=leftHip&&rightHip?mix(leftHip,rightHip,.5):add(mid,mul(down,span*1.20));
    let delta=sub(hip,mid);
    if(delta.y<span*.45)delta=mul(down,span*1.2);
    const dlen=Math.hypot(delta.x,delta.y)||1;
    const torsoLen=clamp(dlen,span*.85,span*1.65)*Number(lengthSlider.value)/100;
    const hem=add(mid,mul(unit(delta),torsoLen));
    const hipWidth=leftHip&&rightHip?dist(leftHip,rightHip):span*.78;
    const half=clamp(hipWidth*.59,span*.39,span*.60)*scale;

    // 소매 먼저, 몸통을 나중에 그려 어깨 경계가 덜 두드러지게 함.
    arm(texture,'left',left,landmark(leftIdx+2),landmark(leftIdx+4),span*scale,down,long);
    arm(texture,'right',right,landmark(rightIdx+2),landmark(rightIdx+4),span*scale,down,long);

    const collarLift=mul(down,span*-.095);
    const tl=add(left,collarLift), tr=add(right,collarLift);
    const bl=sub(hem,mul(axis,half)), br=add(hem,mul(axis,half));
    const chestL=mix(tl,bl,.32), chestR=mix(tr,br,.32);
    quad(texture,[[.275,0],[.725,0],[.725,.32],[.275,.32]],
      [tl,tr,chestR,chestL]);
    quad(texture,[[.275,.32],[.725,.32],[.725,1],[.275,1]],
      [chestL,chestR,br,bl]);

    accessories(head,eyes||span*.23,angle);
  };
})();
