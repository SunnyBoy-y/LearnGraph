from movie import *
import movie as m,os
from PIL import ImageChops
raw=I.open('../../inputs/43e45a5390d53002cffd/image (9).png').convert('RGB');paper='#fcfcfc';black='#292929';navy='#1e4096';line='#63748b'
chrome=I.open('../../inputs/bf980bdb6091b752e9b2/image (7).png').convert('RGB');assert chrome.size==(2160,1574)
m.prompt='我想要学习这个项目，帮我梳理这个项目的代码架构！（图文并茂，多图！）'
page=I.new('RGB',(1599,3100),paper);page.paste(raw.crop((0,0,1540,1086)));d=D.Draw(page)
def arrow(x,y):d.line((x,y,x,y+57),line,4);d.line([(x-13,y+40),(x,y+57),(x+13,y+40)],line,4)
box(page,(243,1089,1317,1204),'#dbeafe',20);txt(page,780,1145,'backend / FastAPI · /api/v1',37,navy,0,'mm');arrow(780,1204)
box(page,(243,1274,1317,1430),'#f0f6ff',20,'#93bbfb');txt(page,780,1322,'业务服务 + Agent 编排 + 后台任务',36,navy,0,'mm');txt(page,780,1380,'聊天 / 目标 / 图谱 / 资料 / 记忆 / 练习 / 调度',31,'#354459',0,'mm');d.line((780,1430,780,1460),line,4);d.line((314,1460,1246,1460),line,4)
for x,s,u in [(314,'数据库与文件','会话、图谱、状态'),(780,'Provider 适配','模型、搜索、语音'),(1246,'执行与扩展','桌面工具、MCP、沙箱')]:
 arrow(x,1460);box(page,(x-222,1526,x+222,1682),'#eff6ff',20,'#9ac2fd');txt(page,x,1576,s,35,navy,0,'mm');txt(page,x,1633,u,30,'#34475a',0,'mm')
def para(y,s,b=0):
 assert font(32,b).getlength(s)<1470;txt(page,52,y,s,32,black,b)
para(1750,'读代码时，可以先从聊天页面入手。试着追踪一次发送操作，看看消息是怎样回到界面的。');para(1855,'② 发送一条消息后，哪些文件参与了处理？',1);para(1934,'点击下面的步骤，查看每一步对应的文件和职责。')
para(2507,'为什么回答能一段一段显示？',1);para(2580,'后端通过 SSE 持续发送事件。前端收到事件就可以更新消息，不必等整段回答生成完毕。');para(2670,'读到这里，你可以打开 sse.ts，找一找 parseSseResponse 是怎样解析事件的。')
xs=[255,605,955,1305];steps=[20,21,22.5,24];ex=['把你的问题封装成 API 请求，发往后端。','接收聊天请求，并确定当前工作区。','ChatService 组织上下文，协调模型和工具。','解析返回的事件，聊天页面逐步显示回答。']
def screen(t):
 scroll=round(666*e(t,17.45,18.65)+1110*e(t,19.34,20.25));a=page.copy();p=D.Draw(a)
 if t<11.7:
  p.rectangle((0,198,1599,3100),paper);txt(a,52,263,'正在思考'+'.'*int(t*6%4),26,'#626262',0)
 elif t<15.5:
  for k,y in enumerate([338,396,454,534,592,650,732]):
   r=max(0,min(1,(t-12.15-k*.425)/.401));x=round(50+r*1460)
   if r<1:p.rectangle((x,y-24,1530,y+24),paper)
  p.rectangle((0,round(790+890*e(t,15,15.5)),1598,3100),paper)
 j=sum(t>=s for s in steps[1:]);box(a,(55,2012,1506,2402),'white',22,'#e1e5eb');
 for i,x in enumerate(xs):
  box(a,(x-153,2054,x+153,2142),'#e7effd' if i==j else '#f6f7f8',13);txt(a,x,2097,str(i+1)+'  '+labels[i],33,navy if i==j else black,int(i==j),'mm')
 txt(a,111,2224,paths[j],36,black,1);txt(a,111,2314,ex[j],33,black,0)
 r=e(t,steps[j]+.3,steps[j]+.77)
 if r:p.line([(111+i*font(36,1).getlength(paths[j])/80,2257-3*sin(i/20)) for i in range(round(80*r)+1)],'#88b6f3',4)
 if abs(t-16)<.01:assert ImageChops.difference(a.crop((0,0,1540,1013)),raw.crop((0,0,1540,1013))).getbbox() is None
 out=chrome.copy();D.Draw(out).rectangle((530,0,2159,1229),paper);out.paste(a.crop((0,scroll,1599,scroll+1176)),(533,36));out.paste(raw.crop((1546,700,1598,765)),(2079,736));return out

def render(t):
 if t<10.7:
  a=frame(t)
  if 5.62<t<6.52:
   r=e(t,5.62,6.14);D.Draw(a).line([(357+i*2,363-5*sin(i/26)) for i in range(int(85*r)+1)],'#db7048',4)
  return a
 if t>=29.38:return hero(t-8.45,True)
 a=screen(t);cx,cy,z=key(t,[(10.7,1355,785,.81),(11.46,1313,477,.811),(17.45,1313,477,.811),(18.65,1313,583,.665),(19.34,1313,583,.665),(20.25,1313,539,.81),(25.14,1313,539,.81),(26,1080,787,.416)])
 X=640-z*cx;Y=360-z*cy;w=2160*z;h=1574*z;out=bg.copy();box(out,(X-10,Y-5,X+w+10,Y+h+17),'#8a93b3',22);box(out,(X-10,Y-10,X+w+10,Y+h+10),ink,23)
 view=a.transform((W,H),I.Transform.AFFINE,(1/z,0,-X/z,0,1/z,-Y/z),2);mask=I.new('L',(W,H));box(mask,(X,Y,X+w,Y+h),255,15);out.paste(view,(0,0),mask)
 if 20.26<t<24.62:
  x,y=key(t,[(20.26,320,2123),(20.96,674,2123),(22,674,2123),(22.46,1024,2123),(23.46,1024,2123),(23.97,1374,2123),(24.62,1492,2171)]);pointer(out,X+(533+x)*z,Y+(36+y-1776)*z,t-4)
 if t<10.9:out=I.blend(frame(10.69),out,e(t,10.7,10.9))
 if t>=29:return I.blend(out,hero(t-8.45,True),e(t,29,29.38))
 return out
name='LearnGraph-08-Chat';proc=sp.Popen(('ffmpeg -v error -y -f rawvideo -pix_fmt rgb24 -s 1280x720 -r 30 -i - -i score2.wav -c:v libx264 -preset veryfast -crf 13 -pix_fmt yuv420p -c:a aac -b:a 160k -movflags +faststart '+name+'.mp4').split(),stdin=sp.PIPE)
for i in range(960):
 if not(481<=i<=523 or 781<=i<870):buf=render(i/30).tobytes()
 proc.stdin.write(buf)
proc.stdin.close();assert proc.wait()==0
for w,f in [(704,12),(640,12),(640,10),(576,9),(512,8)]:
 sp.run(['ffmpeg','-v','error','-y','-i',name+'.mp4','-vf',f'fps={f},scale={w}:-2:flags=area,split[a][b];[a]palettegen=max_colors=112[p];[b][p]paletteuse=dither=none:diff_mode=rectangle','-loop','0',name+'.gif'],check=True);size=os.stat(name+'.gif').st_size;print(w,f,size,flush=True)
 if size<4000000:break
assert size<4000000
im=I.open(name+'.gif');assert im.info['loop']==0;print(im.n_frames);im.seek(im.n_frames-1);im.load()
