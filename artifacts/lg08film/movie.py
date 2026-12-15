from PIL import Image as I,ImageDraw as D,ImageFont as F,ImageColor,ImageFilter as B
from math import *
import glob,subprocess as sp,functools
W,H=1280,720
ink='#141c39';blue='#4258ec';white='#fbfbfb'
A,Z,M=[I.open(glob.glob('../../inputs/*/image (%d).png'%i)[0]).convert('RGB') for i in [4,5,6]]
logo=A.crop((38,47,102,111))
def e(t,a,b):
 u=max(0,min(1,(t-a)/(b-a)));return u*u*(3-2*u)
def key(t,K):
 for (a,*x),(b,*y) in zip(K,K[1:]):
  if t<=b:return [v+(w-v)*e(t,a,b) for v,w in zip(x,y)]
 return K[-1][1:]
@functools.lru_cache(None)
def font(n,b):return F.truetype('C:/Windows/Fonts/'+['msyh.ttc','msyhbd.ttc','arialbd.ttf'][b],n)
def txt(im,x,y,s,n,c=ink,b=1,anchor='lm'):D.Draw(im).text((x,y),s,font=font(n,b),fill=c,anchor=anchor)
def box(im,r,c,rad=20,o=None,w=2):D.Draw(im).rounded_rectangle(tuple(map(round,r)),rad,fill=c,outline=o,width=w)
def place(im,obj,x,y,z=1,r=0):
 if z<.01:return
 if z!=1:obj=obj.resize((max(1,round(obj.width*z)),max(1,round(obj.height*z))),I.Resampling.LANCZOS)
 if r:obj=obj.rotate(r,expand=True,resample=2)
 im.paste(obj,(round(x-obj.width/2),round(y-obj.height/2)),obj if obj.mode=='RGBA' else None)
def grad(w,h,c,d):
 a=I.new('RGB',(1,2));a.putdata(list(map(ImageColor.getrgb,[c,d])));return a.resize((w,h),2)
def ball(im,x,y,w,h,c,d):
 a=I.new('RGBA',(w*2,h*2));p=D.Draw(a);l,m=map(ImageColor.getrgb,[c,d]);
 for i in range(151):
  u=i/151;r=1-u;v=u**.48;xx=w*(1-.28*u);yy=h*(1-.42*u);p.ellipse((xx-w*r,yy-h*r,xx+w*r,yy+h*r),tuple(round(j*v+k*(1-v)) for j,k in zip(l,m)))
 place(im,a,x,y,.5)
bg=grad(W,H,'#e0e9ff','#fbf8ff');p=D.Draw(bg)
for x,y,c in [(930,355,'#c6caff'),(100,700,'#bdeffb'),(1210,650,'#ffdbc8')]:p.ellipse((x-310,y-300,x+310,y+300),c)
bg=bg.filter(B.GaussianBlur(120));stage=bg.copy();ball(stage,939,599,614,116,'#ffffff','#afb7ee');ball(stage,936,593,465,53,'#636ab1','#e0e4ff');ball(stage,923,494,328,227,'#8189ff','#3234ac');ball(stage,786,525,124,123,'#a8adff','#4548cf');ball(stage,1064,525,124,123,'#a8adff','#4548cf')
def head(ok):
 a=I.new('RGBA',(380,370));p=D.Draw(a);hair=('#515578','#16162e');skin=('#ffe1b1','#e47856');ball(a,190,174,317,295,*hair)
 for x in [48,332]:ball(a,x,222,52,70,*skin)
 ball(a,190,211,272,259,*skin)
 for x,y,w,h in [(111,127,124,93),(184,98,181,121),(273,133,93,100),(235,75,107,97),(128,74,115,96)]:ball(a,x,y,w,h,*hair)
 for x in [129,251]:
  p.ellipse((x-52,175,x+52,263),outline=ink,width=8);p.line((x-17,161+(0 if ok else (9 if x<150 else -9)),x+17,161),ink,6)
  if ok:p.arc((x-15,210,x+15,239),180,360,ink,6)
  else:ball(a,x,222,20,34,'#454567','#12142a');p.ellipse((x-5,210,x+1,216),'white')
 p.line((177,216,203,216),ink,7);ball(a,190,249,28,23,*skin)
 if ok:p.arc((159,252,221,298),10,170,'#773638',7)
 else:p.arc((170,277,210,301),198,342,'#773638',6)
 return a
heads=[head(i) for i in range(2)];laptop=I.new('RGBA',(460,215));box(laptop,(27,0,433,199),'#828bb0',21);box(laptop,(29,1,431,194),'#e6edfe',20);box(laptop,(32,4,428,192),'#bac9e6',18);box(laptop,(0,188,459,211),'#8791b6',12);box(laptop,(1,186,458,199),'#edf4ff',6);place(laptop,logo,230,100,.84)
def badge(s):
 a=I.new('RGBA',(180,180));
 for i in range(11,-1,-1):txt(a,88+i*.48,80+i,s,157,'#2938ac' if i else blue,2,'mm')
 return a
q=badge('?')
def hero(t,end=False):
 a=stage.copy();u=t-20.6 if end else t;place(a,heads[int(end)],927,269+sin(u*5)*6,1,(-8 if not end else 2)+sin(u*4)*3);place(a,laptop,938,502);ball(a,1160,579,60,58,'#fff1bd','#ff8845');ball(a,714,601,37,37,'#afffea','#1cbfa8')
 if end:
  v=e(u,.12,.58);ball(a,1114,140,round(94*v)+2,round(94*v)+2,'#87ffce','#009775');
  if v>.85:D.Draw(a).line([(1092,140),(1108,155),(1137,123)],'white',9,joint='curve')
 else:
  for i,(x,y,z,r) in enumerate([(1122,161,.96,-13),(750,115,.58,17),(1171,277,.39,9)]):
   v=e(u,.22+i*.21,.57+i*.21);place(a,q,x,y+8*sin(u*5+i),z*v*(1+.14*sin(v*pi)),r+4*sin(u*5))
 for i,(s,n,c) in enumerate([('LearnGraph',66,ink),('v0.8  正式发布',57,blue),('从一条请求，读懂整个仓库。',32,ink)] if end else [('接手一个仓库，',64,ink),('从哪一行读起？',64,blue),('先问 LearnGraph。',33,ink)]):
  v=e(u,.06+i*.22,.48+i*.22);b=I.new('RGBA',(620,110));txt(b,3,55,s,n,c);b.putalpha(b.getchannel('A').point(lambda x:int(x*v)));place(a,b,389,[275,369,481][i]+32*(1-v))
 place(a,logo,111,157,.89);txt(a,155,157,'LearnGraph   /   桌面版' if not end else 'DESKTOP    /    RELEASE',21,ink,1 if not end else 2);return a
prompt='帮我梳理项目架构。多画些图，再用交互演示一条聊天请求。'
Z=Z.copy();D.Draw(Z).rectangle((898,80,2014,136),Z.getpixel((985,72)));txt(Z,926,107,prompt,33,ink,0);D.Draw(Z).rectangle((570,280,926,355),white)
flow=Z.copy();D.Draw(flow).rectangle((535,0,2159,1228),white);txt(flow,604,80,'一条聊天请求，经过哪些模块？',49);txt(flow,605,166,'从前端发出消息，到回答逐步出现在屏幕上。',32,'#555f74',0)
box(flow,(592,242,2032,1100),'#f2f5fe',40,'#dee4fa');txt(flow,666,330,'LearnGraph  架构探索台',43);txt(flow,668,411,'聊天链路    /    点击节点查看源码',29,blue)
labels=['发出请求','后端接收','业务编排','流式显示'];paths=['frontend/src/api/sessions.ts','backend/app/api/routers/chat.py','backend/app/services/chat.py','frontend/src/api/sse.ts'];descs=['前端封装消息，交给统一的 API 客户端。','聊天路由接收请求，并获取当前工作区。','ChatService 组织上下文，调用模型和所需工具。','解析返回的事件，聊天界面逐步更新。']
def pointer(im,x,y,t):
 p=D.Draw(im)
 for k in (4.5,6.5,10.5,17,18.5,20):
  if k<=t<k+.32:
   u=e(t,k,k+.32);r=14+36*u;p.ellipse((x-r,y-r,x+r,y+r),outline=blue,width=max(1,int(5*(1-u))))
 pts=[(x+i,y+j) for i,j in [(0,0),(2,36),(11,28),(19,44),(26,40),(18,25),(32,24),(0,0)]];p.line(pts,'white',6,joint='curve');p.polygon(pts,ink)
def UI(t):
 if t<10.7:
  a=A.copy()
  if 4.5<=t<6.7:
   a=I.blend(a,M,e(t,4.5,4.72)*(1-e(t,6.53,6.7)))
   if 5.47<t<6.56:box(a,(622,354,1042,420),None,15,blue,4)
  if t>=6.7:
   a.paste(Z.crop((575,1229,860,1310)),(580,611));p=D.Draw(a);p.rectangle((680,803,1668,872),'white');k=int(len(prompt)*min(1,max(0,(t-7.25)/2.48)));s=prompt[:k];txt(a,690,836,s,34,ink,0);x=692+font(34,0).getlength(s);p.line((x,817,x,858),blue,3);p.ellipse((1970,802,2044,876),ink);p.line((2007,858,2007,820),'white',4);p.line([(1991,837),(2007,820),(2023,837)],'white',4)
  x,y=key(t,[(3,1450,990),(4.38,644,838),(4.83,644,838),(5.85,811,394),(6.53,811,394),(7.3,818,953),(9.55,1030,969),(10.42,2007,839)])
 elif t<15.85:
  a=Z.copy();p=D.Draw(a);p.rectangle((545,1139,2100,1228),white);p.line((1307,1135,1307,1175),'#64748b',4);box(a,(763,1170,1853,1282),'#deebff');txt(a,1308,1225,'FastAPI     /api/v1',41,blue,1,'mm');p.line((1308,1282,1308,1324),'#7786af',5);box(a,(765,1324,1851,1425),'#e6e3ff');txt(a,1308,1374,'ChatService    ·    业务编排',38,ink,1,'mm');p.rectangle((540,1428,2120,1573),white)
  if t<13.2:
   h=round(275+1170*e(t,10.95,13.2));p.rectangle((540,h,2140,1574),white)
   if t<11.58:txt(a,580,304,'正在梳理项目结构'+'.'*int(t*8%4),30,blue)
  x,y=0,0
 else:
  a=flow.copy();p=D.Draw(a);j=sum(t>=i for i in [17,18.5,20]);p.line((795,580,1770,580),'#b5c5ea',6)
  for i,s in enumerate(labels):
   l=663+327*i;box(a,(l,507,l+275,651),blue if i==j else 'white',25,'#cdd6ec');txt(a,l+137,576,s,39,'white' if i==j else ink,1,'mm')
  box(a,(664,725,1962,1018),'white',25);txt(a,718,803,'0%d   /   04'%(j+1),29,blue,2);txt(a,719,876,paths[j],43,ink,2);txt(a,719,957,descs[j],34,ink,0)
  x,y=key(t,[(15.85,856,670),(16.4,856,636),(16.95,1167,612),(18,1167,612),(18.45,1494,612),(19.52,1494,612),(19.96,1821,612)])
 cx,cy,z=key(t,[(2,1080,787,.403),(3.3,1080,787,.403),(4.32,846,798,1.24),(4.7,846,798,1.24),(5.62,844,408,1.61),(6.5,844,408,1.61),(7.32,1110,787,1.0),(9.62,1176,787,1.0),(10.38,1355,785,.81),(10.7,1355,785,.81),(11.36,1300,409,.79),(12.35,1296,600,.8),(13.8,1308,1083,.79),(14.7,1308,1083,.79),(15.7,1080,787,.408),(16.42,1313,644,.75),(18.8,1313,644,.75),(20.21,1313,644,.75),(21.08,1080,787,.402)])
 X=640-z*cx;Y=360-z*cy;w=2160*z;h=1574*z
 out=bg.copy();box(out,(X-10,Y-5,X+w+10,Y+h+17),'#8a93b3',22);box(out,(X-10,Y-10,X+w+10,Y+h+10),ink,23)
 view=a.transform((W,H),I.Transform.AFFINE,(1/z,0,-X/z,0,1/z,-Y/z),2);mask=I.new('L',(W,H));box(mask,(X,Y,X+w,Y+h),255,15);out.paste(view,(0,0),mask)
 if x and 3.01<t<20.35:pointer(out,X+x*z,Y+y*z,t)
 return out

def frame(t):
 if t<2.24:return hero(t)
 if t>=21.35:return hero(t-0.45,True)
 a=UI(t)
 if t<3.08:
  v=e(t,2.24,3.08);b=hero(t);place(b,a,937-297*v,501-141*v,.04+.96*v,-9*(1-v));return b
 if t>=20.97:return I.blend(a,hero(t-.45,True),e(t,20.97,21.35))
 if 10.7<=t<10.98:a=I.blend(UI(10.69),a,e(t,10.7,10.98))
 if 15.85<=t<16.17:a=I.blend(UI(15.84),a,e(t,15.85,16.17))
 for i,(start,end,s) in enumerate([(3.45,4.94,'点击输入框左端的 ＋'),(5,6.75,'选择「精致解答」'),(7,10.53,'说清需求，加上你的学习偏好'),(11,12.92,'先看全局'),(13,15.35,'再看各层如何连接'),(16,20.46,'点击节点，沿着请求读源码')]):
  if start<t<end:
   v=e(t,start,start+.22)*(1-e(t,end-.18,end));y=665+100*(1-v);w=font(26,1).getlength(s)/2+34;box(a,(640-w,y-30,640+w,y+30),ink,30);txt(a,640,y-2,s,26,'white',1,'mm')
 return a
if __name__=='__main__':
 p=sp.Popen('ffmpeg -v error -y -f rawvideo -pix_fmt rgb24 -s 1280x720 -r 30 -i - -i track.wav -c:v libx264 -preset veryfast -crf 16 -pix_fmt yuv420p -c:a aac -b:a 160k -movflags +faststart LearnGraph-v0.8.mp4'.split(),stdin=sp.PIPE)
 for i in range(720):
  p.stdin.write(frame(i/30).tobytes())
  if i%120==0:print(i,flush=True)
 p.stdin.close();assert p.wait()==0