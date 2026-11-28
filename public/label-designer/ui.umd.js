(function(v,g){typeof exports=="object"&&typeof module<"u"?g(exports,require("qrlayout-core")):typeof define=="function"&&define.amd?define(["exports","qrlayout-core"],g):(v=typeof globalThis<"u"?globalThis:v||self,g(v.QRLayoutUI={},v.QRLayoutCore))})(this,(function(v,g){"use strict";class S{constructor(t,e=()=>{}){this.undoStack=[],this.redoStack=[],this.MAX_UNDO=20,this._layout=t,this.onStackChange=e}get layout(){return this._layout}get canUndo(){return this.undoStack.length>0}get canRedo(){return this.redoStack.length>0}snapshot(){this.undoStack.push(JSON.stringify(this._layout)),this.undoStack.length>this.MAX_UNDO&&this.undoStack.shift(),this.redoStack=[],this.onStackChange()}capture(){return JSON.stringify(this._layout)}pushRaw(t){this.undoStack.push(t),this.undoStack.length>this.MAX_UNDO&&this.undoStack.shift(),this.redoStack=[],this.onStackChange()}undo(){return this.canUndo?(this.redoStack.push(JSON.stringify(this._layout)),this._layout=JSON.parse(this.undoStack.pop()),this.onStackChange(),this._layout):null}redo(){return this.canRedo?(this.undoStack.push(JSON.stringify(this._layout)),this._layout=JSON.parse(this.redoStack.pop()),this.onStackChange(),this._layout):null}replace(t){this._layout=t}}class k{constructor(t,e,i){this.pxPerUnit=1,this.isDragging=!1,this.snapToGrid=!1,this.GRID_SIZE=1,this.canvas=t,this.overlay=e,this.printer=i}async render(t,e){try{await this.printer.renderToCanvas(t,e,this.canvas);const i=this.canvas.getBoundingClientRect();i.width>0&&t.width>0&&(this.pxPerUnit=i.width/t.width)}catch(i){console.error("[qrlayout-ui] Canvas render failed:",i)}}updateOverlay(t,e,i,s,n){this.isDragging||(this.overlay.style.width=this.canvas.style.width,this.overlay.style.height=this.canvas.style.height),this.snapToGrid&&this.pxPerUnit>0?(this.overlay.style.setProperty("--grid-dot-spacing",`${this.GRID_SIZE*this.pxPerUnit}px`),this.overlay.classList.add("show-grid")):this.overlay.classList.remove("show-grid");const r=new Set(t.map(a=>a.id));this.overlay.querySelectorAll(".editor-item").forEach(a=>{r.has(a.dataset.id)||a.remove()}),t.forEach(a=>{let o=this.overlay.querySelector(`.editor-item[data-id="${a.id}"]`);if(!o){o=document.createElement("div"),o.className="editor-item",o.dataset.id=a.id;const l=document.createElement("div");l.className="resize-handle",o.appendChild(l),this.overlay.appendChild(o)}const d=o.querySelector(".resize-handle");d.onmousedown=l=>{l.preventDefault(),l.stopPropagation(),n(l,a,o)},o.onmousedown=l=>{l.target.classList.contains("resize-handle")||(l.preventDefault(),i(a.id,l.ctrlKey||l.metaKey),s(l,a,o))},o.classList.toggle("selected",e.has(a.id)),o.style.left=`${a.x*this.pxPerUnit}px`,o.style.top=`${a.y*this.pxPerUnit}px`,o.style.width=`${a.w*this.pxPerUnit}px`,o.style.height=`${a.h*this.pxPerUnit}px`})}startDrag(t,e,i,s,n,r){this.isDragging=!0;const a=t.clientX,o=t.clientY,d=e.x,l=e.y,h=u=>this.snapToGrid?Math.round(u/this.GRID_SIZE)*this.GRID_SIZE:u,p=s.map(u=>({el:u,x:u.x,y:u.y})),c=u=>{const x=(u.clientX-a)/this.pxPerUnit,E=(u.clientY-o)/this.pxPerUnit;e.x=h(d+x),e.y=h(l+E),i.style.left=`${e.x*this.pxPerUnit}px`,i.style.top=`${e.y*this.pxPerUnit}px`,p.forEach(({el:y,x:C,y:M})=>{y.x=h(C+x),y.y=h(M+E);const m=this.overlay.querySelector(`.editor-item[data-id="${y.id}"]`);m&&(m.style.left=`${y.x*this.pxPerUnit}px`,m.style.top=`${y.y*this.pxPerUnit}px`)}),n()},f=()=>{this.isDragging=!1,r(),window.removeEventListener("mousemove",c),window.removeEventListener("mouseup",f)};window.addEventListener("mousemove",c),window.addEventListener("mouseup",f)}startResize(t,e,i,s,n){this.isDragging=!0;const r=t.clientX,a=t.clientY,o=e.w,d=e.h,l=c=>this.snapToGrid?Math.round(c/this.GRID_SIZE)*this.GRID_SIZE:c,h=c=>{e.w=l(Math.max(this.GRID_SIZE,o+(c.clientX-r)/this.pxPerUnit)),e.h=l(Math.max(this.GRID_SIZE,d+(c.clientY-a)/this.pxPerUnit)),i.style.width=`${e.w*this.pxPerUnit}px`,i.style.height=`${e.h*this.pxPerUnit}px`,s()},p=()=>{this.isDragging=!1,n(),window.removeEventListener("mousemove",h),window.removeEventListener("mouseup",p)};window.addEventListener("mousemove",h),window.addEventListener("mouseup",p)}}class P{constructor(t,e){this.panel=t,this.content=e}show(t,e,i,s,n){s&&i?i.style.display="flex":i&&(i.style.display="none"),this.panel.style.display="block",this.content.innerHTML=this.buildHTML(t),this.bindAlignButtons(n),this.bindFieldSuggestions(t,e,n),this.bindSpecialInputs(t,n),this.bindPropLinks(t,n),this.bindStyleToggles(t,n)}hide(t){this.panel.style.display="none",t&&(t.style.display="none")}showMultiSelection(t,e,i,s){i&&e?e.style.display="flex":e&&(e.style.display="none"),this.panel.style.display="block",this.content.innerHTML=this.buildMultiSelectHTML(t),this.content.querySelectorAll(".align-relative-btn").forEach(n=>{n.addEventListener("click",()=>s.alignRelative(n.dataset.align))}),this.content.querySelectorAll(".align-label-btn").forEach(n=>{n.addEventListener("click",()=>s.alignToLabel(n.dataset.align))})}buildMultiSelectHTML(t){const e=i=>`
            <button class="btn btn-icon btn-outline ${i}" data-align="left"     title="左对齐"      style="width:28px;height:28px;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="6" height="8" rx="1"/><line x1="1" y1="1" x2="1" y2="13"/></svg></button>
            <button class="btn btn-icon btn-outline ${i}" data-align="center-h" title="水平居中"   style="width:28px;height:28px;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="3" width="6" height="8" rx="1"/><line x1="7" y1="1" x2="7" y2="13"/></svg></button>
            <button class="btn btn-icon btn-outline ${i}" data-align="right"    title="右对齐"     style="width:28px;height:28px;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="3" width="6" height="8" rx="1"/><line x1="13" y1="1" x2="13" y2="13"/></svg></button>
            <div class="align-sep"></div>
            <button class="btn btn-icon btn-outline ${i}" data-align="top"      title="顶对齐"       style="width:28px;height:28px;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="8" height="6" rx="1"/><line x1="1" y1="1" x2="13" y2="1"/></svg></button>
            <button class="btn btn-icon btn-outline ${i}" data-align="center-v" title="垂直居中"     style="width:28px;height:28px;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="8" height="6" rx="1"/><line x1="1" y1="7" x2="13" y2="7"/></svg></button>
            <button class="btn btn-icon btn-outline ${i}" data-align="bottom"   title="底对齐"    style="width:28px;height:28px;"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="5" width="8" height="6" rx="1"/><line x1="1" y1="13" x2="13" y2="13"/></svg></button>
        `;return`
            <div style="text-align:center;padding:10px 0 12px;background:var(--panel-bg-alt);border-radius:8px;border:1px solid var(--border-color);margin-bottom:14px;">
                <div style="font-size:0.8125rem;font-weight:600;color:var(--text-primary);">已选中 ${t} 个元素</div>
                <div style="font-size:0.75rem;color:var(--text-secondary);margin-top:2px;">Ctrl+点击 可添加或移除</div>
            </div>
            <div class="align-toolbar">
                <span class="align-toolbar-label">元素之间对齐</span>
                <div class="align-toolbar-btns">${e("align-relative-btn")}</div>
            </div>
            <div style="height:1px;background:var(--border-color);margin:10px 0;"></div>
            <div class="align-toolbar" style="margin-bottom:0;">
                <span class="align-toolbar-label">相对于标签对齐</span>
                <div class="align-toolbar-btns">${e("align-label-btn")}</div>
            </div>
        `}buildHTML(t){return`
            ${this.buildAlignToolbarHTML()}
            <div class="form-group">
                ${this.buildQrSeparatorHTML(t)}
                ${this.buildBarcodeFormatHTML(t)}
                <label>内容</label>
                <textarea data-prop="content-val" rows="2">${t.content}</textarea>
                <div class="field-buttons" data-el="field-suggestions"></div>
            </div>
            <div class="form-row">
                <div class="form-group" style="flex:1;"><label>X 坐标</label><input type="number" step="0.01" data-prop="x" value="${t.x.toFixed(2)}"></div>
                <div class="form-group" style="flex:1;"><label>Y 坐标</label><input type="number" step="0.01" data-prop="y" value="${t.y.toFixed(2)}"></div>
            </div>
            <div class="form-row">
                <div class="form-group" style="flex:1;"><label>宽度</label><input type="number" step="0.01" data-prop="w" value="${t.w.toFixed(2)}"></div>
                <div class="form-group" style="flex:1;"><label>高度</label><input type="number" step="0.01" data-prop="h" value="${t.h.toFixed(2)}"></div>
            </div>
            ${this.buildTextStylesHTML(t)}
            ${this.buildBarcodeNoticeHTML(t)}
        `}buildAlignToolbarHTML(){return`
            <div class="align-toolbar">
                <span class="align-toolbar-label">相对于标签对齐</span>
                <div class="align-toolbar-btns">
                    <button class="btn btn-icon btn-outline align-btn" data-align="left" title="左对齐" style="width:28px;height:28px;">
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="6" height="8" rx="1"/><line x1="1" y1="1" x2="1" y2="13"/></svg>
                    </button>
                    <button class="btn btn-icon btn-outline align-btn" data-align="center-h" title="水平居中" style="width:28px;height:28px;">
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="3" width="6" height="8" rx="1"/><line x1="7" y1="1" x2="7" y2="13"/></svg>
                    </button>
                    <button class="btn btn-icon btn-outline align-btn" data-align="right" title="右对齐" style="width:28px;height:28px;">
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="3" width="6" height="8" rx="1"/><line x1="13" y1="1" x2="13" y2="13"/></svg>
                    </button>
                    <div class="align-sep"></div>
                    <button class="btn btn-icon btn-outline align-btn" data-align="top" title="顶对齐" style="width:28px;height:28px;">
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="8" height="6" rx="1"/><line x1="1" y1="1" x2="13" y2="1"/></svg>
                    </button>
                    <button class="btn btn-icon btn-outline align-btn" data-align="center-v" title="垂直居中" style="width:28px;height:28px;">
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="8" height="6" rx="1"/><line x1="1" y1="7" x2="13" y2="7"/></svg>
                    </button>
                    <button class="btn btn-icon btn-outline align-btn" data-align="bottom" title="底对齐" style="width:28px;height:28px;">
                        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="5" width="8" height="6" rx="1"/><line x1="1" y1="13" x2="13" y2="13"/></svg>
                    </button>
                </div>
            </div>
        `}buildQrSeparatorHTML(t){return t.type!=="qr"?"":`
            <label>字段分隔符</label>
            <input type="text" id="prop-qr-separator" placeholder="例如 | 或 -" value="${t.qrSeparator||""}">
        `}buildBarcodeFormatHTML(t){if(t.type!=="barcode")return"";const e=t.barcodeFormat||"CODE128";return`
            <label>条码格式</label>
            <select id="prop-barcode-format">
                <option value="CODE128" ${e==="CODE128"?"selected":""}>CODE128 — 通用 / 物流</option>
                <option value="EAN13"   ${e==="EAN13"?"selected":""}>EAN-13 — 零售 (12 位数字)</option>
                <option value="UPCA"    ${e==="UPCA"?"selected":""}>UPC-A — 美国零售 (11 位数字)</option>
                <option value="CODE39"  ${e==="CODE39"?"selected":""}>CODE39 — 工业 / 维修</option>
                <option value="ITF14"   ${e==="ITF14"?"selected":""}>ITF-14 — 纸箱 / 托盘 (13 位数字)</option>
            </select>
        `}buildTextStylesHTML(t){if(t.type!=="text")return"";const e=t.style?.fontWeight,i=t.style?.textAlign,s=t.style?.verticalAlign,n=e==="normal"?"selected":"",r=e==="bold"?"selected":"",a=i==="left"?"active":"",o=i==="center"?"active":"",d=i==="right"?"active":"",l=s==="top"?"active":"",h=s==="middle"?"active":"",p=s==="bottom"?"active":"";return`
            <div style="height: 1px; background: var(--border-color); margin: 16px 0;"></div>
            <div class="form-row">
                <div class="form-group" style="flex:1;">
                    <label>字号</label>
                    <input type="number" data-prop="fontSize" value="${t.style?.fontSize||12}">
                </div>
                <div class="form-group" style="flex:1;">
                    <label>字重</label>
                    <select data-prop="fontWeight">
                        <option value="normal" ${n}>常规</option>
                        <option value="bold"   ${r}>加粗</option>
                    </select>
                </div>
            </div>
            <div class="form-group">
                <label>水平对齐</label>
                <div class="toggle-group" style="width: 100%;">
                    <button class="toggle-btn prop-align-h ${a}"   data-val="left"   style="flex:1;">左</button>
                    <button class="toggle-btn prop-align-h ${o}" data-val="center" style="flex:1;">中</button>
                    <button class="toggle-btn prop-align-h ${d}"  data-val="right"  style="flex:1;">右</button>
                </div>
            </div>
            <div class="form-group">
                <label>垂直对齐</label>
                <div class="toggle-group" style="width: 100%;">
                    <button class="toggle-btn prop-align-v ${l}"    data-val="top"    style="flex:1;">上</button>
                    <button class="toggle-btn prop-align-v ${h}" data-val="middle" style="flex:1;">中</button>
                    <button class="toggle-btn prop-align-v ${p}" data-val="bottom" style="flex:1;">下</button>
                </div>
            </div>
        `}buildBarcodeNoticeHTML(t){return t.type!=="barcode"?"":`
            <p style="font-size: 0.75rem; color: var(--text-secondary); margin: 12px 0 0; line-height: 1.5;">
                EAN-13 需要 12 位数字 &nbsp;·&nbsp; UPC-A 需要 11 位数字 &nbsp;·&nbsp; ITF-14 需要 13 位数字
            </p>
        `}bindAlignButtons(t){this.content.querySelectorAll(".align-btn").forEach(e=>{e.addEventListener("click",()=>t.align(e.dataset.align))})}bindFieldSuggestions(t,e,i){const s=this.content.querySelector('[data-el="field-suggestions"]');!e||!s||e.fields.forEach(n=>{const r=document.createElement("div");r.className="field-pill",r.innerText=`+ ${n.label}`,r.onclick=()=>{t.content+=`{{${n.name}}}`,i.refreshPanel(),i.update()},s.appendChild(r)})}bindSpecialInputs(t,e){const i=this.content.querySelector("#prop-qr-separator");i&&i.addEventListener("input",n=>{t.qrSeparator=n.target.value,e.update()});const s=this.content.querySelector("#prop-barcode-format");s&&s.addEventListener("change",n=>{e.snapshot();const r=n.target.value;t.barcodeFormat=r,e.update()})}bindPropLinks(t,e){const i=(s,n,r=!1,a)=>{const o=this.content.querySelector(`[data-prop="${s}"]`);if(!o)return;let d=null;o.addEventListener("focus",()=>{d=e.capture()}),o.addEventListener("input",l=>{const h=l.target.value,p=r?Number.parseFloat(h)||0:h;if(a){t.style||(t.style={});const c=t.style;c[a]=p}else t[n]=p;e.update()}),o.addEventListener("blur",()=>{d!==null&&(e.pushRaw(d),d=null)})};i("content-val","content"),i("x","x",!0),i("y","y",!0),i("w","w",!0),i("h","h",!0),i("fontSize","style",!0,"fontSize"),i("fontWeight","style",!1,"fontWeight")}bindStyleToggles(t,e){this.content.querySelectorAll(".prop-align-h").forEach(i=>{i.addEventListener("click",()=>{e.snapshot(),t.style=t.style||{},t.style.textAlign=i.dataset.val,e.refreshPanel(),e.update()})}),this.content.querySelectorAll(".prop-align-v").forEach(i=>{i.addEventListener("click",()=>{e.snapshot(),t.style=t.style||{},t.style.verticalAlign=i.dataset.val,e.refreshPanel(),e.update()})})}}function L(){return`
    <header>
        <div data-el="header-left"></div>
        <div style="display: flex; gap: 8px; align-items: center;">
            <button class="btn btn-icon btn-outline" data-el="undo-btn" data-action="undo" title="撤销 (Ctrl+Z)" disabled>
                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>
            </button>
            <button class="btn btn-icon btn-outline" data-el="redo-btn" data-action="redo" title="重做 (Ctrl+Y)" disabled>
                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 7v6h-6"/><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13"/></svg>
            </button>
            <div style="width: 1px; height: 24px; background: var(--border-color);"></div>
            <button class="btn btn-icon btn-outline" data-action="toggle-theme" title="切换深色模式">
                <svg class="sun-icon" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display: none;"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>
                <svg class="moon-icon" xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>
            </button>
            <button class="btn btn-primary" data-action="save">保存布局</button>
        </div>
    </header>
    <div class="main-container">
        <div class="edit-view" style="display: flex; flex: 1; height: 100%;">
            <!-- LEFT SIDEBAR: CONFIG & ELEMENTS -->
            <aside class="sidebar">
                <!-- Configuration -->
                <div class="sidebar-section">
                    <div class="sidebar-title">布局设置</div>
                    <div class="form-group">
                        <label>目标实体</label>
                        <select data-input="entity">
                            <option value="">请选择实体...</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>内部布局名称</label>
                        <input type="text" data-input="name" placeholder="标准标签" />
                    </div>
                    <div class="form-group">
                        <label>尺寸预设</label>
                        <select data-input="preset">
                            <option value="">自定义</option>
                            <option value="100x60mm">胸牌 — 100 × 60 mm</option>
                            <option value="100x50mm">欧盟标准 — 100 × 50 mm</option>
                            <option value="50x25mm">迷你标签 — 50 × 25 mm</option>
                            <option value="62x29mm">兄弟 QL — 62 × 29 mm</option>
                            <option value="4x6in">快递面单 — 4" × 6"</option>
                            <option value="3x2in">资产标签 — 3" × 2"</option>
                            <option value="2x1in">小标签 — 2" × 1"</option>
                        </select>
                    </div>
                    <div class="form-row">
                        <div class="form-group" style="flex: 1">
                            <label data-label="width">宽度 (mm)</label>
                            <input type="number" data-input="width" value="100" step="0.01" min="1" />
                        </div>
                        <div class="form-group" style="flex: 1">
                            <label data-label="height">高度 (mm)</label>
                            <input type="number" data-input="height" value="60" step="0.01" min="1" />
                        </div>
                    </div>
                    <div class="form-group">
                        <label>计量单位</label>
                        <select data-input="unit">
                            <option value="mm">毫米 (mm)</option>
                            <option value="cm">厘米 (cm)</option>
                            <option value="in">英寸 (in)</option>
                            <option value="px">像素 (px)</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>背景颜色</label>
                        <div class="color-picker-wrapper">
                            <input type="color" data-input="bg-picker" class="color-preview" style="padding: 0; border: 1px solid var(--border-color); cursor: pointer; background: none;" />
                            <input type="text" data-input="bg" value="#ffffff" placeholder="#ffffff" />
                        </div>
                    </div>
                </div>

                <!-- Elements List -->
                <div class="sidebar-section">
                    <div class="sidebar-title">
                        元素
                        <div style="display: flex; gap: 6px">
                            <button class="btn btn-outline btn-sm" data-action="add-text" title="添加文字">+ 文字</button>
                            <button class="btn btn-outline btn-sm" data-action="add-qr" title="添加二维码">+ 二维码</button>
                            <button class="btn btn-outline btn-sm" data-action="add-barcode" title="添加条码">+ 条码</button>
                        </div>
                    </div>
                    <div data-el="elements-container" class="element-list" style="margin-top: 8px;"></div>
                </div>

                <!-- Sample Data + Previews -->
                <div class="sidebar-section" style="margin-top: auto; border-top: 1px solid var(--border-color); border-bottom: none;">
                    <button class="btn btn-outline btn-block" data-action="edit-sample-data" style="gap: 10px;">
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><path d="M8 13h2"/><path d="M8 17h2"/><path d="M14 13h2"/><path d="M14 17h2"/></svg>
                        编辑示例数据
                    </button>
                    <div style="display:flex;gap:6px;margin-top:8px;">
                        <button class="btn btn-outline" style="flex:1;gap:6px;font-size:0.75rem;" data-action="preview-pdf" title="PDF 预览">
                            <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="15" y2="17"/></svg>
                            PDF 预览
                        </button>
                        <button class="btn btn-outline" style="flex:1;gap:6px;font-size:0.75rem;" data-action="preview-zpl" title="热敏打印机 ZPL 预览">
                            <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
                            ZPL 预览
                        </button>
                    </div>
                </div>
            </aside>

            <!-- CENTER: CANVAS -->
            <main class="preview-area">
                <button id="toggle-left" class="sidebar-toggle" title="显示/隐藏设置">☰</button>
                <button id="toggle-right" class="sidebar-toggle" title="显示/隐藏属性" style="display: none;">✎</button>

                <div class="canvas-wrapper">
                    <canvas data-el="preview-canvas"></canvas>
                    <div data-el="editor-overlay" class="editor-overlay"></div>
                </div>

                <div class="canvas-toolbar">
                    <label class="snap-grid-label" title="拖动时按 1 单位网格对齐元素">
                        <input type="checkbox" data-action="toggle-grid" />
                        <span>对齐网格</span>
                    </label>
                    <span class="canvas-toolbar-hint">Del — 删除 · 方向键 — 微调 · Shift+方向键 — 微调5倍 · Ctrl+D — 复制 · Ctrl+A — 全选 · Ctrl+点击 — 多选</span>
                </div>
            </main>

            <!-- RIGHT SIDEBAR: PROPERTIES -->
            <aside class="sidebar-right" data-el="property-panel" style="display: none;">
                <div class="sidebar-section">
                    <div class="sidebar-title">元素属性</div>
                    <div data-el="prop-content"></div>
                    <button class="btn btn-danger btn-block" data-action="delete-element" style="margin-top: 24px">删除元素</button>
                </div>
            </aside>
        </div>
    </div>

    <!-- MODAL: PDF PREVIEW -->
    <div class="modal-overlay" data-el="pdf-preview-modal">
        <div class="modal-content" style="max-width:680px;width:95vw;">
            <div class="modal-header">
                <h3>PDF 预览</h3>
                <button class="btn-close" data-action="close-pdf-modal">&times;</button>
            </div>
            <div class="modal-body">
                <div data-el="pdf-preview-container" style="min-height:180px;"></div>
            </div>
            <div class="modal-footer">
                <button class="btn btn-primary" data-action="close-pdf-modal">关闭</button>
            </div>
        </div>
    </div>

    <!-- MODAL: ZPL PREVIEW -->
    <div class="modal-overlay" data-el="zpl-preview-modal">
        <div class="modal-content" style="max-width:860px;width:95vw;">
            <div class="modal-header">
                <h3>ZPL 预览</h3>
                <button class="btn-close" data-action="close-zpl-modal">&times;</button>
            </div>
            <div class="modal-body">
                <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap;">
                    <label style="font-size:0.8125rem;color:var(--text-secondary);white-space:nowrap;">打印机 DPI：</label>
                    <select data-el="zpl-dpi" style="font-size:0.8125rem;padding:4px 8px;border:1px solid var(--border-color);border-radius:6px;background:var(--input-bg);color:var(--text-primary);">
                        <option value="203">203 DPI — 标准桌面</option>
                        <option value="300">300 DPI — 高质量</option>
                        <option value="600">600 DPI — 超高清</option>
                    </select>
                    <button class="btn btn-outline btn-sm" data-action="refresh-zpl-preview">刷新</button>
                    <button class="btn btn-outline btn-sm" data-action="copy-zpl">复制 ZPL</button>
                </div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;">
                    <div>
                        <div class="sidebar-title" style="margin-bottom:8px;">ZPL 代码</div>
                        <textarea data-el="zpl-code" style="width:100%;height:360px;font-family:'Courier New',Courier,monospace;font-size:0.6875rem;resize:vertical;background:var(--panel-bg-alt);border:1px solid var(--border-color);border-radius:6px;padding:10px;color:var(--text-primary);line-height:1.5;box-sizing:border-box;" readonly></textarea>
                    </div>
                    <div>
                        <div class="sidebar-title" style="margin-bottom:8px;">Labelary 预览</div>
                        <div data-el="zpl-preview-image" style="background:#fff;border:1px solid var(--border-color);border-radius:6px;min-height:200px;display:flex;align-items:center;justify-content:center;overflow:hidden;"></div>
                    </div>
                </div>
            </div>
            <div class="modal-footer">
                <button class="btn btn-primary" data-action="close-zpl-modal">关闭</button>
            </div>
        </div>
    </div>

    <!-- MODAL FOR SAMPLE DATA -->
    <div class="modal-overlay" data-el="sample-data-modal">
        <div class="modal-content">
            <div class="modal-header">
                <h3>编辑示例数据</h3>
                <button class="btn-close" data-action="close-modal">&times;</button>
            </div>
            <div class="modal-body">
                <p style="font-size: 0.8125rem; color: var(--text-secondary); margin-bottom: 20px;">
                    修改下方数值即可实时查看它们在标签上的显示效果。
                </p>
                <div data-el="sample-data-container" class="sample-data-grid"></div>
            </div>
            <div class="modal-footer">
                <button class="btn btn-primary" data-action="close-modal">完成编辑</button>
            </div>
        </div>
    </div>
    `}const w=/^#[0-9A-F]{6}$/i;class D{constructor(t){this.selectedIds=new Set,this.isDarkMode=!1,this._previewTimer=null,this.container=t.element,this.entitySchemas=t.entitySchemas||{},this.onSaveCallback=t.onSave;const e=t.initialLayout||{id:"layout-"+Date.now(),name:"新布局",targetEntity:"",width:100,height:60,unit:"mm",backgroundColor:"#ffffff",elements:[]};this.state=new S(e,()=>this.updateUndoButtons()),this.init()}get layout(){return this.state.layout}init(){this.container.classList.add("qrlayout-designer"),this.container.innerHTML=L(),this.cacheDOM(),this.renderEntityOptions(),this.syncInputsFromLayout(),this.bindEvents(),this.renderSampleDataEditor(),this.renderElementsList(),this.updatePreview()}cacheDOM(){const t=a=>this.container.querySelector(a),e=a=>this.container.querySelector(`[data-input="${a}"]`),i=t('[data-el="preview-canvas"]'),s=t('[data-el="editor-overlay"]');this.canvasMgr=new k(i,s,new g.StickerPrinter);const n=t('[data-el="property-panel"]'),r=t('[data-el="prop-content"]');this.propPanel=new P(n,r),this.elementsContainer=t('[data-el="elements-container"]'),this.leftSidebar=t(".sidebar"),this.rightSidebar=t(".sidebar-right"),s.addEventListener("mousedown",a=>{a.target===s&&this.selectElement(null)}),this.undoBtn=t('[data-el="undo-btn"]'),this.redoBtn=t('[data-el="redo-btn"]'),this.toggleRight=t("#toggle-right"),this.sampleDataContainer=t('[data-el="sample-data-container"]'),this.pdfModal=t('[data-el="pdf-preview-modal"]'),this.pdfContainer=t('[data-el="pdf-preview-container"]'),this.zplModal=t('[data-el="zpl-preview-modal"]'),this.zplCodeEl=t('[data-el="zpl-code"]'),this.zplImageContainer=t('[data-el="zpl-preview-image"]'),this.zplDpiSelect=t('[data-el="zpl-dpi"]'),this.inputs={entity:e("entity"),name:e("name"),width:e("width"),height:e("height"),unit:e("unit"),labelWidth:t('[data-label="width"]'),labelHeight:t('[data-label="height"]'),bg:e("bg"),bgPicker:e("bg-picker")}}renderEntityOptions(){const t=this.inputs.entity;for(;t.options.length>1;)t.remove(1);Object.entries(this.entitySchemas).forEach(([e,i])=>{const s=document.createElement("option");s.value=e,s.text=i.label||e,t.add(s)})}syncInputsFromLayout(){this.inputs.entity.value=this.layout.targetEntity||"",this.inputs.name.value=this.layout.name,this.inputs.width.value=String(this.layout.width),this.inputs.height.value=String(this.layout.height),this.inputs.unit.value=this.layout.unit,this.inputs.labelWidth.innerText=`Width (${this.layout.unit})`,this.inputs.labelHeight.innerText=`Height (${this.layout.unit})`;const t=this.layout.backgroundColor||"#ffffff";this.inputs.bg.value=t,w.test(t)&&(this.inputs.bgPicker.value=t)}bindEvents(){this.bindThemeAndSave(),this.bindModalAndNav(),this.bindLayoutInputs(),this.bindElementToolbar(),this.bindKeyboard(),this.bindResizeObserver(),this.bindPreviewModals()}bindThemeAndSave(){this.undoBtn.addEventListener("click",()=>this.undo()),this.redoBtn.addEventListener("click",()=>this.redo()),this.container.querySelector('[data-action="toggle-theme"]')?.addEventListener("click",t=>{this.isDarkMode=!this.isDarkMode,this.container.classList.toggle("dark-mode",this.isDarkMode);const e=t.currentTarget;e.querySelector(".sun-icon").style.display=this.isDarkMode?"block":"none",e.querySelector(".moon-icon").style.display=this.isDarkMode?"none":"block"}),this.container.querySelector('[data-action="save"]')?.addEventListener("click",()=>{this.onSaveCallback?.(this.layout)})}bindModalAndNav(){this.container.querySelector('[data-action="edit-sample-data"]')?.addEventListener("click",()=>{this.renderSampleDataEditor(),this.container.querySelector('[data-el="sample-data-modal"]')?.classList.add("show")}),this.container.querySelectorAll('[data-action="close-modal"]').forEach(t=>{t.addEventListener("click",()=>{this.container.querySelector('[data-el="sample-data-modal"]')?.classList.remove("show")})}),this.container.querySelector("#toggle-left")?.addEventListener("click",()=>{this.leftSidebar.classList.toggle("show")}),this.toggleRight.addEventListener("click",()=>{this.rightSidebar.classList.toggle("show")})}bindLayoutInputs(){this.inputs.entity.onchange=t=>{this.layout.targetEntity=t.target.value,this.renderSampleDataEditor(),this.refreshPropertyPanel(),this.updatePreview()},this.inputs.name.oninput=t=>{this.layout.name=t.target.value},this.inputs.width.oninput=t=>{const e=Number.parseFloat(t.target.value);e>0&&(this.layout.width=e,this.schedulePreview())},this.inputs.height.oninput=t=>{const e=Number.parseFloat(t.target.value);e>0&&(this.layout.height=e,this.schedulePreview())},this.inputs.unit.onchange=t=>{this.layout.unit=t.target.value,this.inputs.labelWidth.innerText=`Width (${this.layout.unit})`,this.inputs.labelHeight.innerText=`Height (${this.layout.unit})`,this.updatePreview()},this.inputs.bg.oninput=t=>{const e=t.target.value;this.layout.backgroundColor=e,w.test(e)&&(this.inputs.bgPicker.value=e),this.schedulePreview()},this.inputs.bgPicker.oninput=t=>{const e=t.target.value;this.layout.backgroundColor=e,this.inputs.bg.value=e,this.schedulePreview()}}bindElementToolbar(){this.container.querySelector('[data-action="add-text"]')?.addEventListener("click",()=>{this.state.snapshot();const e="t"+Date.now();this.layout.elements.push({id:e,type:"text",x:10,y:10,w:40,h:10,content:"New Text"}),this.selectElement(e),this.updatePreview()}),this.container.querySelector('[data-action="add-qr"]')?.addEventListener("click",()=>{this.state.snapshot();const e="q"+Date.now();this.layout.elements.push({id:e,type:"qr",x:5,y:5,w:20,h:20,content:"{{id}}"}),this.selectElement(e),this.updatePreview()}),this.container.querySelector('[data-action="add-barcode"]')?.addEventListener("click",()=>{this.state.snapshot();const e="b"+Date.now();this.layout.elements.push({id:e,type:"barcode",x:5,y:5,w:50,h:15,content:"{{id}}",barcodeFormat:"CODE128"}),this.selectElement(e),this.updatePreview()}),this.container.querySelector('[data-action="delete-element"]')?.addEventListener("click",()=>{this.deleteSelectedElement()}),this.container.querySelector('[data-action="toggle-grid"]')?.addEventListener("change",e=>{this.canvasMgr.snapToGrid=e.target.checked,this.refreshOverlay()}),this.container.querySelector('[data-input="preset"]')?.addEventListener("change",e=>{const i=e.target.value;i&&(this.applyPreset(i),e.target.value="")})}bindKeyboard(){this._keyHandler=t=>this.handleKeyDown(t),document.addEventListener("keydown",this._keyHandler)}handleKeyDown(t){const e=document.activeElement?.tagName;if(e==="INPUT"||e==="TEXTAREA"||e==="SELECT")return;const i=t.ctrlKey||t.metaKey;i&&t.key==="z"&&!t.shiftKey?(t.preventDefault(),this.undo()):i&&(t.key==="y"||t.key==="z"&&t.shiftKey)?(t.preventDefault(),this.redo()):i&&t.key==="a"?(t.preventDefault(),this.selectAll()):(t.key==="Delete"||t.key==="Backspace")&&this.selectedIds.size>0?(t.preventDefault(),this.deleteSelectedElement()):["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(t.key)&&this.selectedIds.size>0?(t.preventDefault(),this.nudgeSelected(t.key,t.shiftKey?5:1)):i&&t.key==="d"&&this.selectedIds.size>0?(t.preventDefault(),this.duplicateSelected()):t.key==="Escape"&&this.selectElement(null)}bindResizeObserver(){this._resizeObserver=new ResizeObserver(()=>{this.container.offsetWidth>768&&(this.leftSidebar.classList.remove("show"),this.rightSidebar.classList.remove("show")),this.refreshPropertyPanel()}),this._resizeObserver.observe(this.container)}refreshOverlay(){this.canvasMgr.updateOverlay(this.layout.elements,this.selectedIds,(t,e)=>this.selectElement(t,e),(t,e,i)=>{this.state.snapshot();const s=this.layout.elements.filter(n=>this.selectedIds.has(n.id)&&n.id!==e.id);this.canvasMgr.startDrag(t,e,i,s,()=>this.refreshPropertyPanel(),()=>{this.updatePreview(),this.refreshPropertyPanel()})},(t,e,i)=>{this.state.snapshot(),this.canvasMgr.startResize(t,e,i,()=>this.refreshPropertyPanel(),()=>{this.updatePreview(),this.refreshPropertyPanel()})})}renderSampleDataEditor(){if(!this.sampleDataContainer)return;const t=this.layout.targetEntity;if(!t||!this.entitySchemas[t]){this.sampleDataContainer.innerHTML=`
                <div style="font-size: 0.75rem; color: var(--text-secondary); padding: 12px; background: var(--panel-bg-alt); border-radius: 8px; border: 1px dashed var(--border-color); text-align: center; display: flex; flex-direction: column; gap: 8px; align-items: center;">
                    <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="opacity: 0.5;"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>
                    <span>请在上方选择实体以查看字段</span>
                </div>
            `;return}const e=this.entitySchemas[t];this.sampleDataContainer.innerHTML="";const i=document.createElement("div");i.className="sample-data-grid-container",e.fields.forEach(s=>{const n=document.createElement("div");n.className="form-group",n.style.margin="0";const r=document.createElement("label");r.style.display="flex",r.style.justifyContent="space-between",r.innerHTML=`
                <span>${s.label||s.name}</span>
                <code style="font-size: 0.625rem; opacity: 0.6; background: var(--panel-bg-alt); padding: 1px 4px; border-radius: 3px;">{{${s.name}}}</code>
            `;const a=document.createElement("input");a.type="text",a.value=e.sampleData[s.name]||"",a.placeholder=`请输入 ${s.name} 示例...`,a.style.fontSize="0.8125rem",a.oninput=o=>{e.sampleData[s.name]=o.target.value,this.schedulePreview()},n.appendChild(r),n.appendChild(a),i.appendChild(n)}),this.sampleDataContainer.appendChild(i)}renderElementsList(){this.elementsContainer.innerHTML="",this.layout.elements.forEach(t=>{const e=document.createElement("div");e.className=`element-item ${this.selectedIds.has(t.id)?"active":""}`,e.innerHTML=`
                <div class="element-info">
                    <span class="element-name">${({text:"文字",qr:"二维码",barcode:"条码"})[t.type]||t.type.toUpperCase()}</span>
                    <span class="element-sub">${String(t.content).substring(0,20)}</span>
                </div>
            `,e.onclick=i=>this.selectElement(t.id,i.ctrlKey||i.metaKey),this.elementsContainer.appendChild(e)})}selectElement(t,e=!1){t===null?this.selectedIds.clear():e?this.selectedIds.has(t)?this.selectedIds.delete(t):this.selectedIds.add(t):(!this.selectedIds.has(t)||this.selectedIds.size>1)&&(this.selectedIds=new Set([t])),this.renderElementsList(),this.refreshPropertyPanel(),this.refreshOverlay(),this.selectedIds.size>0&&this.container.offsetWidth<=768&&this.rightSidebar.classList.add("show")}selectAll(){this.selectedIds=new Set(this.layout.elements.map(t=>t.id)),this.renderElementsList(),this.refreshPropertyPanel(),this.refreshOverlay()}refreshPropertyPanel(){const t=this.container.offsetWidth<=768;if(this.selectedIds.size===0){this.propPanel.hide(this.toggleRight);return}if(this.selectedIds.size>1){this.propPanel.showMultiSelection(this.selectedIds.size,this.toggleRight,t,{alignRelative:s=>this.alignElementsRelative(s),alignToLabel:s=>this.alignAllToLabel(s)});return}const e=this.layout.elements.find(s=>this.selectedIds.has(s.id))??null;if(!e){this.propPanel.hide(this.toggleRight);return}const i=this.layout.targetEntity?this.entitySchemas[this.layout.targetEntity]??null:null;this.propPanel.show(e,i,this.toggleRight,t,{snapshot:()=>this.state.snapshot(),capture:()=>this.state.capture(),pushRaw:s=>this.state.pushRaw(s),update:()=>this.schedulePreview(),align:s=>this.alignElement(s),refreshPanel:()=>this.refreshPropertyPanel()})}async updatePreview(){if(this._previewTimer!==null&&(clearTimeout(this._previewTimer),this._previewTimer=null),!this.canvasMgr.canvas||!this.layout)return;const t=this.layout.targetEntity&&this.entitySchemas[this.layout.targetEntity]?this.entitySchemas[this.layout.targetEntity].sampleData:{};this.canvasMgr.isDragging||await this.canvasMgr.render(this.layout,t),this.refreshOverlay()}schedulePreview(){this._previewTimer!==null&&clearTimeout(this._previewTimer),this._previewTimer=setTimeout(()=>{this._previewTimer=null,this.updatePreview()},80)}undo(){this.state.undo()&&(this.selectedIds.clear(),this.syncInputsFromLayout(),this.renderSampleDataEditor(),this.renderElementsList(),this.refreshPropertyPanel(),this.updatePreview(),this.updateUndoButtons())}redo(){this.state.redo()&&(this.selectedIds.clear(),this.syncInputsFromLayout(),this.renderSampleDataEditor(),this.renderElementsList(),this.refreshPropertyPanel(),this.updatePreview(),this.updateUndoButtons())}updateUndoButtons(){this.undoBtn.disabled=!this.state.canUndo,this.redoBtn.disabled=!this.state.canRedo}nudgeSelected(t,e){const i=this.layout.elements.filter(s=>this.selectedIds.has(s.id));i.length!==0&&(this.state.snapshot(),i.forEach(s=>{t==="ArrowLeft"&&(s.x=Math.max(0,s.x-e)),t==="ArrowRight"&&(s.x+=e),t==="ArrowUp"&&(s.y=Math.max(0,s.y-e)),t==="ArrowDown"&&(s.y+=e)}),this.updatePreview(),this.refreshPropertyPanel())}duplicateSelected(){const t=this.layout.elements.filter(i=>this.selectedIds.has(i.id));if(t.length===0)return;this.state.snapshot();const e=t.map(i=>({...i,id:i.type[0]+Date.now()+Math.random().toString(36).slice(2,4),x:i.x+5,y:i.y+5}));this.layout.elements.push(...e),this.selectedIds=new Set(e.map(i=>i.id)),this.renderElementsList(),this.refreshPropertyPanel(),this.updatePreview()}deleteSelectedElement(){this.selectedIds.size!==0&&(this.state.snapshot(),this.layout.elements=this.layout.elements.filter(t=>!this.selectedIds.has(t.id)),this.selectElement(null),this.updatePreview())}alignElement(t){const e=this.layout.elements.find(n=>this.selectedIds.has(n.id));if(!e)return;this.state.snapshot();const{width:i,height:s}=this.layout;switch(t){case"left":e.x=0;break;case"center-h":e.x=(i-e.w)/2;break;case"right":e.x=i-e.w;break;case"top":e.y=0;break;case"center-v":e.y=(s-e.h)/2;break;case"bottom":e.y=s-e.h;break}this.updatePreview(),this.refreshPropertyPanel()}alignElementsRelative(t){const e=this.layout.elements.filter(a=>this.selectedIds.has(a.id));if(e.length<2)return;this.state.snapshot();const i=Math.min(...e.map(a=>a.x)),s=Math.max(...e.map(a=>a.x+a.w)),n=Math.min(...e.map(a=>a.y)),r=Math.max(...e.map(a=>a.y+a.h));switch(t){case"left":e.forEach(a=>{a.x=i});break;case"center-h":e.forEach(a=>{a.x=(i+s)/2-a.w/2});break;case"right":e.forEach(a=>{a.x=s-a.w});break;case"top":e.forEach(a=>{a.y=n});break;case"center-v":e.forEach(a=>{a.y=(n+r)/2-a.h/2});break;case"bottom":e.forEach(a=>{a.y=r-a.h});break}this.updatePreview(),this.refreshPropertyPanel()}alignAllToLabel(t){const e=this.layout.elements.filter(n=>this.selectedIds.has(n.id));if(e.length===0)return;this.state.snapshot();const{width:i,height:s}=this.layout;e.forEach(n=>{switch(t){case"left":n.x=0;break;case"center-h":n.x=(i-n.w)/2;break;case"right":n.x=i-n.w;break;case"top":n.y=0;break;case"center-v":n.y=(s-n.h)/2;break;case"bottom":n.y=s-n.h;break}}),this.updatePreview(),this.refreshPropertyPanel()}applyPreset(t){const i={"100x60mm":{width:100,height:60,unit:"mm"},"100x50mm":{width:100,height:50,unit:"mm"},"50x25mm":{width:50,height:25,unit:"mm"},"62x29mm":{width:62,height:29,unit:"mm"},"4x6in":{width:4,height:6,unit:"in"},"3x2in":{width:3,height:2,unit:"in"},"2x1in":{width:2,height:1,unit:"in"}}[t];i&&(this.layout.width=i.width,this.layout.height=i.height,this.layout.unit=i.unit,this.syncInputsFromLayout(),this.updatePreview())}bindPreviewModals(){this.container.querySelector('[data-action="preview-pdf"]')?.addEventListener("click",()=>this.openPdfPreview()),this.container.querySelector('[data-action="preview-zpl"]')?.addEventListener("click",()=>this.openZplPreview()),this.container.querySelectorAll('[data-action="close-pdf-modal"]').forEach(t=>t.addEventListener("click",()=>this.pdfModal.classList.remove("show"))),this.container.querySelectorAll('[data-action="close-zpl-modal"]').forEach(t=>t.addEventListener("click",()=>this.zplModal.classList.remove("show"))),this.container.querySelector('[data-action="refresh-zpl-preview"]')?.addEventListener("click",()=>{this.refreshZplPreview()}),this.container.querySelector('[data-action="copy-zpl"]')?.addEventListener("click",()=>{navigator.clipboard.writeText(this.zplCodeEl.value).catch(()=>{})}),this.zplDpiSelect.addEventListener("change",()=>{this.refreshZplPreview()})}getSampleData(){return this.layout.targetEntity&&this.entitySchemas[this.layout.targetEntity]?this.entitySchemas[this.layout.targetEntity].sampleData:{}}toInches(t,e){switch(e){case"in":return t;case"mm":return t/25.4;case"cm":return t/2.54;case"px":return t/96;default:return t/25.4}}openPdfPreview(){this.pdfModal.classList.add("show"),this.pdfContainer.innerHTML='<div style="text-align:center;padding:40px;color:var(--text-secondary);">Generating PDF…</div>',this.generatePdfPreview()}async generatePdfPreview(){const t=this.getSampleData();try{const i=(await this.canvasMgr.printer.exportToPDF(this.layout,[t])).output("blob"),s=URL.createObjectURL(i);this.pdfContainer.innerHTML=`
                <div style="margin-bottom:10px;display:flex;gap:8px;">
                    <a href="${s}" download="${this.layout.name||"标签"}.pdf" class="btn btn-outline btn-sm">下载 PDF</a>
                </div>
                <iframe src="${s}" style="width:100%;height:480px;border:1px solid var(--border-color);border-radius:6px;"></iframe>
            `}catch{try{const e=await this.canvasMgr.printer.renderToDataURL(this.layout,t);this.pdfContainer.innerHTML=`
                    <p style="font-size:0.8125rem;color:var(--text-secondary);margin-bottom:12px;padding:8px 12px;background:var(--panel-bg-alt);border-radius:6px;border:1px solid var(--border-color);">
                        PDF 导出需要可选的 <code>jspdf</code> 包（<code>npm install jspdf</code>）。当前显示 PNG 预览：
                    </p>
                    <img src="${e}" style="max-width:100%;border:1px solid var(--border-color);border-radius:4px;display:block;">
                `}catch{this.pdfContainer.innerHTML='<div style="color:red;padding:20px;">预览失败，请确保布局中已添加元素。</div>'}}}openZplPreview(){this.zplModal.classList.add("show"),this.refreshZplPreview()}async refreshZplPreview(){const t=this.getSampleData(),e=Number.parseInt(this.zplDpiSelect.value,10),[i]=await this.canvasMgr.printer.exportToZPLAsync(this.layout,[t],{dpi:e});this.zplCodeEl.value=i,this.zplImageContainer.innerHTML='<div style="color:var(--text-secondary);font-size:0.8125rem;padding:20px;">正在加载 Labelary 预览…</div>';try{const s=Math.round(e/25.4),n=this.toInches(this.layout.width,this.layout.unit).toFixed(3),r=this.toInches(this.layout.height,this.layout.unit).toFixed(3),a=await fetch(`https://api.labelary.com/v1/printers/${s}dpmm/labels/${n}x${r}/0/`,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:i});if(!a.ok)throw new Error(`Labelary ${a.status}`);const o=await a.blob(),d=URL.createObjectURL(o);this.zplImageContainer.innerHTML=`
                <img src="${d}" alt="ZPL 标签预览" style="max-width:100%;max-height:400px;display:block;margin:auto;">
            `}catch{this.zplImageContainer.innerHTML=`
                <div style="font-size:0.8125rem;color:var(--text-secondary);padding:20px;text-align:center;line-height:1.7;">
                    <div style="margin-bottom:6px;">&#9888; Labelary 预览需要联网。</div>
                    <div>可复制 ZPL 代码并粘贴到
                        <a href="https://labelary.com/viewer.html" target="_blank" rel="noopener" style="color:var(--primary-color);">labelary.com/viewer.html</a>
                    </div>
                </div>
            `}}destroy(){this._previewTimer!==null&&clearTimeout(this._previewTimer),document.removeEventListener("keydown",this._keyHandler),this._resizeObserver.disconnect(),this.container.innerHTML="",this.container.classList.remove("qrlayout-designer")}}Object.defineProperty(v,"StickerPrinter",{enumerable:!0,get:()=>g.StickerPrinter}),v.QRLayoutDesigner=D,Object.defineProperty(v,Symbol.toStringTag,{value:"Module"})}));
