from movie import *
import movie as old, os, wave
from pathlib import Path
from PIL import ImageChops
coral='#fa5637';mint='#067b69';gray='#526481'
base=I.open('../../inputs/bf980bdb6091b752e9b2/image (7).png').convert('RGB');p=D.Draw(base);p.rectangle((530,0,2159,1229),white);p.rectangle((535,1504,2159,1573),white)
old.prompt='帮我梳理项目架构，多画些图，再带我交互读源码。'
def mark(a,x,y,rx,ry,t,c=coral):
 if t<=0:return
 pts=[];p=D.Draw(a)
 for i in range(int(128*min(t,1))+1):
  q=3.89+i*.053;xx=rx*cos(q);yy=ry*sin(q);pts.append((round(x+xx+2*sin(q*3)),round(y+yy-.046*xx+2*cos(q*4))))
 p.line(pts,c,6,joint='curve');u,v=pts[-1];p.ellipse((u-4,v-4,u+4,v+4),c)
 if t>.8:
  for i in range(3):
   q=-1.1+.46*i;u=x+rx*.85+18*cos(q);v=y-ry*.9+20*sin(q);r=22*min(1,(t-.8)*5);p.line((u,v,u+r*cos(q),v+r*sin(q)),c,5)
def swipe(a,x,y,w,v):
 if v>0:D.Draw(a).line([(x+i*w/100,y-6*sin(i*.034)+2*sin(i*.11)) for i in range(round(100*v)+1)],coral,7,joint='curve')
def chart(t):
 a=base.copy();p=D.Draw(a);box(a,(844,51,2030,168),'#e6efff',52);txt(a,1437,105,old.prompt,40,ink,0,'mm')
 if t<11.45:
  txt(a,610,283,'正在梳理仓库',41,blue)
  for i in range(3):
   y=285+8*sin(t*12-i);x=895+25*i;p.ellipse((x,y,x+12,y+12),blue)
  return a
 txt(a,605,266,'先看全局：LearnGraph 的代码分几层？',54)
 txt(a,605,355,'界面发出请求，后端协调模型、工具和数据。',40,gray,0)
 box(a,(589,438,2034,1156),'#f2f5fc',42,'#dbe4f7');nodes=[(1308,571,892,'交互界面','React   /   frontend',blue,'#ffffff'),(1308,794,892,'后端编排','FastAPI   /   ChatService',ink,'#ffffff'),(851,1034,416,'模型调用','providers', '#dedfff','#382889'),(1308,1034,416,'工具执行','AgentToolRuntime','#c5f5e9','#055d4f'),(1765,1034,416,'数据读写','SQLAlchemy','#ffe5c6','#804014')]
 for i,(x,y,w,s,b,col,fg) in enumerate(nodes):
  start=[11.8,12.35,13,13.17,13.34][i];v=e(t,start,start+.34)
  if i and t>=start-.24:
   top=648 if i==1 else 871;mid=top+(y-77-top)//2;u=e(t,start-.24,start+.06);end=round(1308+(x-1308)*u);p.line([(1308,top),(1308,mid),(end,mid),(end,mid+(y-77-mid)*u)],'#8093b6',6)
  if v:
   m=I.new('RGBA',(w,156));box(m,(0,0,w-1,155),col,30);txt(m,w/2,48,s,46,fg,1,'mm');txt(m,w/2,111,b,38,fg,2,'mm');place(a,m,x,y,.65+.35*v+.055*sin(pi*v))
 mark(a,1454,828,151,39,e(t,13.76,14.41));return a

def lesson(t):
 a=base.copy();p=D.Draw(a);txt(a,594,117,'点开一条请求，看它走过哪些文件',56);txt(a,594,221,'从「发送」到「显示」，逐步读懂聊天链路。',40,gray,0)
 box(a,(583,321,2034,1148),'#f0f4ff',42,'#d6def7');txt(a,655,409,'交互学习   /   聊天链路',42,ink);st=[19,21,22.5,24];j=sum(t>=s for s in st)-1;j=max(j,0);xs=[798,1139,1480,1821];p.line((798,583,1821,583),'#b3c3e3',8);p.line((798,583,798+341*sum(e(t,s-.42,s) for s in st[1:]),583),blue,8)
 for i,x in enumerate(xs):
  box(a,(x-143,508,x+143,658),blue if i==j else ('#cdeee6' if i<j else 'white'),28);txt(a,x,579,labels[i],44,'white' if i==j else ink,1,'mm')
 box(a,(642,743,1976,1090),'white',28);txt(a,708,812,'0%d   /   04'%(j+1),34,blue,2);txt(a,708,904,paths[j],51,ink,2);txt(a,708,1014,['把你的问题封装成 API 请求。','路由接收请求，确认工作区。','ChatService 组织上下文，调用模型。','解析流式事件，回答逐步出现在屏幕上。'][j],43,ink,0);width=font(51,2).getlength(paths[j]);assert width<1200;swipe(a,708,947,width,e(t,st[j]+.29,st[j]+.86))
 if t>=24:mark(a,1821,583,159,94,e(t,24.32,24.91))
 if t>26.35:
  u=e(t,26.35,26.84);p.line([(1710,809),(1731,809+19*u),(1731+42*u,809-26*u)],mint,10,joint='curve');
  if u==1:txt(a,1795,808,'已走完',36,mint)
 return a

def main(t):
 if t<10.7:
  a=frame(t)
  if 3.91<t<4.5:mark(a,640+(644-846)*1.24,360+40*1.24,46,43,e(t,4.22,4.48))
  if 5.62<t<6.54:mark(a,442,327,171,58,e(t,5.62,6.19))
  if 8.89<t<9.87:swipe(a,640+(690+9*34-key(t,[(7.32,1110),(9.62,1176)])[0]),444,135,e(t,8.89,9.45))
  return a
 if t>=29.38:return hero(t-8.45,True)
 cx,cy,z=key(t,[(10.7,1355,785,.81),(11.4,1309,410,.77),(11.96,1309,410,.77),(13.59,1309,794,.79),(14.86,1309,794,.79),(15.8,1080,787,.416),(19.24,1080,787,.416),(20,1309,698,.767),(25.1,1309,698,.767),(26,1080,787,.416)])
 if t<19:a=chart(t)
 elif t<19.32:
  a=chart(18);r=round(1230*e(t,19,19.32));a.paste(a.crop((530,r,2160,1230)),(530,0));a.paste(lesson(19).crop((530,0,2160,r)),(530,1230-r))
 else:a=lesson(t)
 assert a.crop((530,1160,2160,1230)).getextrema()==((251,251),)*3 or 19<=t<=19.32
 X=640-z*cx;Y=360-z*cy;w=2160*z;h=1574*z;out=bg.copy();box(out,(X-10,Y-5,X+w+10,Y+h+17),'#8a93b3',22);box(out,(X-10,Y-10,X+w+10,Y+h+10),ink,23)
 view=a.transform((W,H),I.Transform.AFFINE,(1/z,0,-X/z,0,1/z,-Y/z),2);mask=I.new('L',(W,H));box(mask,(X,Y,X+w,Y+h),255,15);out.paste(view,(0,0),mask)
 if 20<t<24.34:
  x,y=key(t,[(20,856,665),(20.45,856,625),(20.98,1197,625),(22.02,1197,625),(22.48,1538,625),(23.52,1538,625),(23.98,1879,625),(24.34,1911,712)]);pointer(out,X+x*z,Y+y*z,t-4)
 if t<10.86:out=I.blend(frame(10.68),out,e(t,10.7,10.86))
 if t>=29:return I.blend(out,hero(t-8.45,True),e(t,29,29.38))
 return out
src=Path('score.py').read_text(encoding='utf8').replace('D=24','D=32').replace(']]*2+',']]*3+').replace('j<11','j<15').replace('10.5,17,18.5,20','10.5,13,21,22.5,24').replace('21.5+i','29.5+i').replace('track.wav','score2.wav');exec(src,{})
name='LearnGraph-08-Rev2';p=sp.Popen(('ffmpeg -v error -y -f rawvideo -pix_fmt rgb24 -s 1280x720 -r 30 -i - -i score2.wav -c:v libx264 -preset veryfast -crf 13 -pix_fmt yuv420p -c:a aac -b:a 160k -movflags +faststart '+name+'.mp4').split(),stdin=sp.PIPE)
for i in range(960):
 if not(475<=i<570 or 781<=i<791 or 807<=i<870):buf=main(i/30).tobytes()
 p.stdin.write(buf)
 if not i%240:print(i,flush=True)
p.stdin.close();assert p.wait()==0
