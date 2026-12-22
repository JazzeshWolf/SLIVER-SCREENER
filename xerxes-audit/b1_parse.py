# NSE bhavcopies (F&O + cash + index closes) -> one parquet per year. usage: b1_parse.py <scratch>
import sys,os,glob,zipfile,io,re
import pandas as pd,numpy as np
from multiprocessing import Pool
S=sys.argv[1]
def fo(p):
    d=os.path.basename(p)[:10]
    try: z=zipfile.ZipFile(p); x=pd.read_csv(z.open(z.namelist()[0]),low_memory=False)
    except Exception as e: return ('bad',d,str(e))
    if 'TckrSymb' in x:
        x=x[x.FinInstrmTp.isin(['STO','IDO','STF','IDF'])]
        o=pd.DataFrame(dict(opt=x.FinInstrmTp.isin(['STO','IDO']),idx=x.FinInstrmTp.isin(['IDO','IDF']),sym=x.TckrSymb,exp=pd.to_datetime(x.XpryDt),k=x.StrkPric,t=x.OptnTp,o=x.OpnPric,h=x.HghPric,l=x.LwPric,c=x.ClsPric,last=x.LastPric,st=x.SttlmPric,vol=x.TtlTradgVol,oi=x.OpnIntrst,doi=x.ChngInOpnIntrst,val=x.TtlTrfVal,und=x.UndrlygPric,lot=x.NewBrdLotQty))
    else:
        x=x.rename(columns=lambda c:c.strip()); 
        o=pd.DataFrame(dict(opt=x.INSTRUMENT.isin(['OPTSTK','OPTIDX']),idx=x.INSTRUMENT.isin(['OPTIDX','FUTIDX']),sym=x.SYMBOL,exp=pd.to_datetime(x.EXPIRY_DT,format='%d-%b-%Y'),k=x.STRIKE_PR,t=x.OPTION_TYP,o=x.OPEN,h=x.HIGH,l=x.LOW,c=x.CLOSE,last=np.nan,st=x.SETTLE_PR,vol=x.CONTRACTS,oi=x.OPEN_INT,doi=x.CHG_IN_OI,val=x.VAL_INLAKH*1e5,und=np.nan,lot=np.nan))
    o['sym']=o.sym.astype(str).str.strip(); D=pd.Timestamp(d); o.insert(0,'d',D)
    o=o[(~o.idx)|o.sym.isin(['NIFTY','BANKNIFTY'])]
    o=o[(o.exp-D).dt.days<=100]
    for c in ['k','o','h','l','c','st','und','last']: o[c]=o[c].astype('float32')
    for c in ['vol','oi','doi','val','lot']: o[c]=o[c].astype('float64')
    return o
def cm(p):
    d=os.path.basename(p)[:10]
    try: z=zipfile.ZipFile(p); x=pd.read_csv(z.open(z.namelist()[0]),low_memory=False)
    except Exception as e: return ('bad',d,str(e))
    if 'TckrSymb' in x:
        x=x[x.SctySrs.isin(['EQ','BE'])]; o=pd.DataFrame(dict(sym=x.TckrSymb,o=x.OpnPric,h=x.HghPric,l=x.LwPric,c=x.ClsPric,pc=x.PrvsClsgPric,v=x.TtlTradgVol))
    else:
        x=x[x.SERIES.isin(['EQ','BE'])]; o=pd.DataFrame(dict(sym=x.SYMBOL,o=x.OPEN,h=x.HIGH,l=x.LOW,c=x.CLOSE,pc=x.PREVCLOSE,v=x.TOTTRDQTY))
    o.insert(0,'d',pd.Timestamp(d)); return o
def ix(p):
    d=os.path.basename(p)[:10]
    try:
        x=pd.read_csv(p); x.columns=[c.strip() for c in x.columns]; n=x['Index Name'].str.strip().str.upper()
        x=x[n.isin(['NIFTY 50','NIFTY BANK','INDIA VIX'])].copy(); x['sym']=n
        f=lambda c:pd.to_numeric(x[c],errors='coerce')
        return pd.DataFrame(dict(d=pd.Timestamp(d),sym=x.sym.map({'NIFTY 50':'NIFTY','NIFTY BANK':'BANKNIFTY','INDIA VIX':'VIX'}),o=f('Open Index Value'),h=f('High Index Value'),l=f('Low Index Value'),c=f('Closing Index Value')))
    except Exception as e: return ('bad',d,str(e))
if __name__=='__main__':
    with Pool(4) as p:
        for nm,f,dr in [('ix',ix,'idx/*.csv'),('cm',cm,'cm/*.zip')]:
            r=p.map(f,sorted(glob.glob(f'{S}/{dr}')),chunksize=8); bad=[x for x in r if isinstance(x,tuple)]; print(nm,len(r),'bad',bad[:5]); pd.concat([x for x in r if not isinstance(x,tuple)]).to_parquet(f'{S}/b_{nm}.pq')
        for y in range(2019,2027):
            r=p.map(fo,sorted(glob.glob(f'{S}/bhav/{y}-*.zip')),chunksize=4); bad=[x for x in r if isinstance(x,tuple)]; o=pd.concat([x for x in r if not isinstance(x,tuple)],ignore_index=True)
            for c in ['sym','t']: o[c]=o[c].astype('category')
            o.to_parquet(f'{S}/b_fo{y}.pq'); print(y,len(r),len(o),'bad',bad[:3],flush=True)
