from math import *
import random,wave,array
R=32000;D=24; a=[0.0]*(R*D);random.seed(95)
def note(t,n,v,d=.65,k=0):
 f=440*2**((n-69)/12);p=2*pi*f/R;s=int(R*t)
 for i in range(min(int(d*R),len(a)-s)):
  u=i/R;b=u/d;x=p*i
  if k==1:y=sin(x+5*(1-exp(-42*u)))
  elif k==2:y=random.uniform(-1,1)*.6+sin(x)*.4
  else:y=sin(x+.38*sin(2*x)*exp(-16*u))+.21*sin(x*2.004)+.1*sin(x*3)
  a[s+i]+=v*y*min(1,u*(3000 if k else 95))*exp(-4*b)*(1-b*b)
for j,c in enumerate([[50,57,61,66,69],[45,52,59,61,64],[47,54,57,62,66],[43,50,57,59,62]]*2+[[50,57,61,66,69],[45,52,59,61,64],[43,50,57,59,62],[50,57,61,66,69]]):
 t=j*2
 for h,m in enumerate(c):note(t+h*.035,m,.058,3.3)
 for i in ([0,3,6] if j<2 else [0,2,3,5,6,7] if j<11 else [0,1,2]):note(t+i*.25,c[[2,3,4,3,2,3,4,3][i]]+12,.065 if i%2 else .09,1.12)
 if 1<=j<11:
  for u in [0,1,1.75]:note(t+u,35,.18,.32,1);note(t+u,c[0]-12,.11,.6)
  for u in [.5,1.5]:note(t+u,74,.076,.14,2)
  for u in [.25,.75,1.25,1.75]:note(t+u,104,.032,.07,2)
for t in [4.5,6.5,10.5,17,18.5,20]:note(t,82,.21,.065,2);note(t+.055,91,.09,.23)
for i in range(26):note(7.35+i*.094,random.randint(60,80),.065,.042,2)
for i,n in enumerate([78,81,85,90]):note(21.5+i*.13,n,.105,1.9)
w=wave.open('track.wav','wb');w.setparams((2,2,R,0,'NONE','NONE'));w.writeframes(array.array('h',(int(30000*tanh((z+.19*a[i-lag])*1.45)*min(1,(len(a)-i)/14000)) for i,z in enumerate(a) for lag in (12000,8000))).tobytes());w.close()