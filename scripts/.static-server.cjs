const http=require("http"),fs=require("fs"),path=require("path");
const root=process.argv[2];
http.createServer((req,res)=>{
  let p=path.join(root, decodeURIComponent(req.url.split("?")[0]));
  if(p.endsWith("/")) p=path.join(p,"index.html");
  fs.readFile(p,(e,d)=>{
    if(e){res.writeHead(404);res.end("not found");return;}
    const ext=path.extname(p);
    const ct={".html":"text/html;charset=utf-8",".js":"text/javascript",".css":"text/css"}[ext]||"application/octet-stream";
    res.writeHead(200,{"content-type":ct});res.end(d);
  });
}).listen(7788,()=>console.log("listening 7788"));
