// Batched transparent instanced quads. The 2D canvas owns clipping, labels and picking.
class GridRenderer {
  private layer?:{canvas:HTMLCanvasElement;gl:WebGL2RenderingContext;size:WebGLUniformLocation};
  private unavailable=false;
  private data=new Float32Array(8192);
  private used=0;
  private ctx!:Ctx;
  private accelerated=false;
  private kind:'heat'|'footprint'='heat';
  private colors=new Map<string,number>();
  enabled=true;
  name='Canvas';
  draws={heat:0,footprint:0};
  private init(){
    const canvas=document.createElement('canvas');
    const gl=canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,depth:false,antialias:false,stencil:false});
    if(!gl)throw Error('WebGL2 unavailable');
    const program=gl.createProgram()!;
    function shader(type:number,source:string){
      const sh=gl!.createShader(type)!;
      gl!.shaderSource(sh,source);gl!.compileShader(sh);
      if(!gl!.getShaderParameter(sh,gl!.COMPILE_STATUS))throw Error('shader');
      gl!.attachShader(program,sh);gl!.deleteShader(sh);
    }
    shader(gl.VERTEX_SHADER,`#version 300 es
      layout(location=0) in vec4 box;
      layout(location=1) in vec4 tint;
      uniform vec2 size;
      out vec4 color;
      void main(){
        vec2 corner=vec2(float(gl_VertexID & 1),float(gl_VertexID >> 1));
        vec2 pos=(box.xy+corner*box.zw)/size;
        gl_Position=vec4(pos*vec2(2.,-2.)+vec2(-1.,1.),0.,1.);
        color=vec4(tint.rgb*tint.a,tint.a);
      }`);
    shader(gl.FRAGMENT_SHADER,`#version 300 es
      precision highp float;
      in vec4 color;
      out vec4 pixel;
      void main(){pixel=color;}`);
    gl.linkProgram(program);
    if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error('link');
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    for(let i=0;i<2;i++){
      gl.vertexAttribPointer(i,4,gl.FLOAT,false,32,i*16);
      gl.vertexAttribDivisor(i,1);gl.enableVertexAttribArray(i);
    }
    gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);
    canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();this.unavailable=true;this.name='Canvas'});
    canvas.addEventListener('webglcontextrestored',()=>{this.unavailable=false;this.layer=undefined});
    this.layer={canvas,gl,size:gl.getUniformLocation(program,'size')!};
  }
  begin(ctx:Ctx,active=true,kind:'heat'|'footprint'='heat'){
    this.kind=kind;
    this.ctx=ctx;this.used=0;
    this.accelerated=this.enabled&&active&&!this.unavailable;
    if(this.accelerated&&!this.layer){
      try{this.init()}catch{this.unavailable=true;this.accelerated=false}
    }
    if(!this.accelerated)this.name='Canvas';
  }
  rect(x:number,y:number,w:number,h:number,hex:string,alpha?:number){
    const c=this.ctx;
    if(!this.accelerated){
      const prev=c.globalAlpha;
      if(alpha!==undefined)c.globalAlpha=alpha;
      c.fillStyle=hex;c.fillRect(x,y,w,h);c.globalAlpha=prev;return;
    }
    let rgb=this.colors.get(hex);
    if(rgb===undefined){
      rgb=parseInt(hex.slice(1,7),16);
      this.colors.set(hex,rgb);
    }
    // Cap each draw at 65,536 instances even when zoomed out over long sessions.
    if(this.used===65536*8)this.flush(this.kind);
    if(this.used===this.data.length){
      const next=new Float32Array(this.data.length*2);next.set(this.data);this.data=next;
    }
    const a=this.data,i=this.used;
    a[i]=x;a[i+1]=y;a[i+2]=w;a[i+3]=h;
    a[i+4]=(rgb>>16)/255;a[i+5]=((rgb>>8)&255)/255;a[i+6]=(rgb&255)/255;
    a[i+7]=alpha??(hex.length===9?parseInt(hex.slice(7),16)/255:1);
    this.used+=8;
  }
  flush(kind:'heat'|'footprint'){
    if(!this.used||!this.layer)return;
    const {canvas,gl,size}=this.layer,c=this.ctx;
    const {width,height}=c.canvas,d=c.getTransform().a;
    try{
      if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
      if(gl.isContextLost()||gl.drawingBufferWidth!==width||gl.drawingBufferHeight!==height)throw Error();
      gl.viewport(0,0,width,height);
      gl.clear(gl.COLOR_BUFFER_BIT);gl.uniform2f(size,width/d,height/d);
      gl.bufferData(gl.ARRAY_BUFFER,this.data.subarray(0,this.used),gl.STREAM_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP,0,4,this.used/8);
      if(gl.getError()!==gl.NO_ERROR)throw Error();
      c.drawImage(canvas,0,0,width/d,height/d);
      this.draws[kind]++;this.name='WebGL2';
    }catch{
      this.name='Canvas';this.unavailable=true;
      const a=this.data;
      for(let i=0;i<this.used;i+=8){
        c.fillStyle='rgba('+Math.round(a[i+4]*255)+','+Math.round(a[i+5]*255)+','+Math.round(a[i+6]*255)+','+a[i+7]+')';
        c.fillRect(a[i],a[i+1],a[i+2],a[i+3]);
      }
    }
    this.used=0;
  }
}
const gridRenderer=new GridRenderer();
